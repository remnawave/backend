import { setTimeout as delay } from 'node:timers/promises';
import pMap from 'p-map';

import { Injectable, Logger, OnModuleDestroy } from '@nestjs/common';

import { RawCacheService } from '@common/raw-cache';
import {
    CACHE_KEYS,
    SUBSCRIPTION_TEMPLATE_TYPE,
    TSubscriptionTemplateType,
} from '@libs/contracts/constants';

const DEFAULT_TEMPLATE_NAME = 'Default';
const CACHE_INVALIDATION_MAX_ATTEMPTS = 3;
const CACHE_INVALIDATION_RETRY_DELAY_MS = 100;
const DEFERRED_RETRY_DELAY_MS = 1_000;
const CACHE_OPERATION_TIMEOUT_MS = 2_000;
const MAX_PENDING_INVALIDATION_KEYS = 500;
const DELETE_CONCURRENCY = 32;

@Injectable()
export class SubscriptionTemplateCacheService implements OnModuleDestroy {
    private readonly logger = new Logger(SubscriptionTemplateCacheService.name);
    private readonly pendingInvalidationKeys = new Map<string, symbol>();
    private readonly activeDeletions = new Set<string>();
    private readonly pendingTimers = new Set<ReturnType<typeof setTimeout>>();
    private readonly shutdown = new AbortController();
    private retryTimer?: ReturnType<typeof setTimeout>;
    private flushPromise?: Promise<void>;

    constructor(private readonly rawCacheService: RawCacheService) {}

    public onModuleDestroy(): void {
        this.shutdown.abort();
        clearTimeout(this.retryTimer);
        this.retryTimer = undefined;
        this.pendingInvalidationKeys.clear();
        this.activeDeletions.clear();
        for (const timer of this.pendingTimers) {
            clearTimeout(timer);
        }
        this.pendingTimers.clear();
    }

    public getPendingInvalidationCount(): number {
        return this.pendingInvalidationKeys.size;
    }

    /**
     * Flushes process-local deferred invalidation keys recorded during a prior Redis outage.
     * Limitations: the queue is in-memory (bounded at 500 keys) and does not survive worker
     * restarts; any remaining staleness is bounded by cache TTL (L1: 30m, Redis: 60m), and
     * MemoryCacheService clears L1 upon Redis subscriber reconnection.
     */
    public flushPendingInvalidations(): Promise<void> {
        if (this.flushPromise) return this.flushPromise;
        if (this.shutdown.signal.aborted || this.pendingInvalidationKeys.size === 0) {
            return Promise.resolve();
        }

        clearTimeout(this.retryTimer);
        this.retryTimer = undefined;
        this.flushPromise = this.flushQueuedKeys().finally(() => {
            this.flushPromise = undefined;
            this.scheduleRetry();
        });
        return this.flushPromise;
    }

    private async flushQueuedKeys(): Promise<void> {
        const queued = [...this.pendingInvalidationKeys];
        for (const [key, generation] of queued) {
            if (this.shutdown.signal.aborted) return;
            if (this.pendingInvalidationKeys.get(key) !== generation) continue;

            try {
                // Keep one deferred delete in flight until Redis settles it. A timeout followed
                // by another delete could stack up offline commands on the same connection.
                await this.deleteKey(key);
                if (this.pendingInvalidationKeys.get(key) === generation) {
                    this.pendingInvalidationKeys.delete(key);
                }
            } catch (error) {
                if (!this.shutdown.signal.aborted) {
                    const message = error instanceof Error ? error.message : String(error);
                    this.logger.warn(
                        `Deferred cache invalidation failed for key ${key}: ${message}`,
                    );
                }
                return;
            }
        }
    }

    private queueInvalidations(keys: string[]): void {
        if (this.shutdown.signal.aborted) return;

        for (const key of keys) {
            if (
                this.pendingInvalidationKeys.has(key) ||
                this.pendingInvalidationKeys.size < MAX_PENDING_INVALIDATION_KEYS
            ) {
                this.pendingInvalidationKeys.set(key, Symbol());
            }
        }
        this.scheduleRetry();
    }

    private scheduleRetry(): void {
        if (
            this.shutdown.signal.aborted ||
            this.retryTimer ||
            this.flushPromise ||
            this.pendingInvalidationKeys.size === 0
        ) {
            return;
        }

        this.retryTimer = setTimeout(() => {
            this.retryTimer = undefined;
            void this.flushPendingInvalidations();
        }, DEFERRED_RETRY_DELAY_MS);
        this.retryTimer.unref();
    }

    private async withOperationTimeout<T>(promise: Promise<T>): Promise<T> {
        const timer = new AbortController();
        const signal = AbortSignal.any([timer.signal, this.shutdown.signal]);
        try {
            return await Promise.race([
                promise,
                delay(CACHE_OPERATION_TIMEOUT_MS, undefined, { signal }).then(() => {
                    throw new Error('Redis cache operation timed out');
                }),
            ]);
        } finally {
            timer.abort();
        }
    }

    public async invalidateTemplateCaches(params: {
        uuid: string;
        templateType: TSubscriptionTemplateType;
        names: Array<string | null | undefined>;
        externalSquadUuids?: string[];
        repopulateGuardDelayMs?: number;
    }): Promise<boolean> {
        if (this.shutdown.signal.aborted) return false;

        const keys = new Set<string>();
        for (const rawName of params.names) {
            const name = rawName ?? DEFAULT_TEMPLATE_NAME;
            keys.add(CACHE_KEYS.SUBSCRIPTION_TEMPLATE(name, params.templateType));
        }
        if (params.templateType === SUBSCRIPTION_TEMPLATE_TYPE.XRAY_JSON) {
            keys.add(CACHE_KEYS.XRAY_JSON_TEMPLATE(params.uuid));
        }
        for (const squadUuid of params.externalSquadUuids ?? []) {
            keys.add(CACHE_KEYS.EXTERNAL_SQUAD_TEMPLATE_NAME(squadUuid, params.templateType));
        }

        const keyList = [...keys];
        if (keyList.length === 0) {
            return true;
        }

        const deleted = await this.deleteKeysWithRetry(params.uuid, keyList);
        if (!deleted) {
            this.queueInvalidations(keyList);
            return false;
        }

        if (
            !this.shutdown.signal.aborted &&
            params.repopulateGuardDelayMs &&
            params.repopulateGuardDelayMs > 0
        ) {
            this.scheduleRepopulationGuard(params.uuid, keyList, params.repopulateGuardDelayMs);
        }

        return true;
    }

    private async deleteKey(key: string): Promise<void> {
        if (
            this.shutdown.signal.aborted ||
            this.activeDeletions.has(key) ||
            this.activeDeletions.size >= MAX_PENDING_INVALIDATION_KEYS
        ) {
            throw new Error('Redis cache deletion is already pending or unavailable');
        }
        this.activeDeletions.add(key);
        try {
            await this.rawCacheService.del(key);
        } finally {
            this.activeDeletions.delete(key);
        }
    }

    private async deleteKeys(keyList: string[]): Promise<void> {
        const batch = new AbortController();
        try {
            await this.withOperationTimeout(
                pMap(keyList, (key) => this.deleteKey(key), {
                    concurrency: DELETE_CONCURRENCY,
                    signal: batch.signal,
                }),
            );
        } finally {
            batch.abort();
        }
    }

    private async deleteKeysWithRetry(templateUuid: string, keyList: string[]): Promise<boolean> {
        for (let attempt = 1; attempt <= CACHE_INVALIDATION_MAX_ATTEMPTS; attempt += 1) {
            try {
                await this.deleteKeys(keyList);
                return true;
            } catch (error) {
                if (this.shutdown.signal.aborted) return false;
                const message = error instanceof Error ? error.message : String(error);
                if (attempt < CACHE_INVALIDATION_MAX_ATTEMPTS) {
                    this.logger.warn(
                        `Cache invalidation attempt ${attempt} failed for template ${templateUuid}: ${message}`,
                    );
                    try {
                        await delay(CACHE_INVALIDATION_RETRY_DELAY_MS * attempt, undefined, {
                            signal: this.shutdown.signal,
                        });
                    } catch {
                        return false;
                    }
                } else {
                    this.logger.error(
                        `Failed to invalidate caches for template ${templateUuid} after ${CACHE_INVALIDATION_MAX_ATTEMPTS} attempts: ${message}`,
                    );
                }
            }
        }
        return false;
    }

    /**
     * Best-effort second invalidation after commit to mitigate read-then-write cache repopulation
     * races across API and Scheduler processes. Does not provide strict linearizability if a
     * concurrent DB read stalls longer than `delayMs`; remaining staleness is bounded by TTL.
     */
    private scheduleRepopulationGuard(
        templateUuid: string,
        keyList: string[],
        delayMs: number,
    ): void {
        const timer = setTimeout(() => {
            this.pendingTimers.delete(timer);
            void this.deleteKeys(keyList).catch((error: unknown) => {
                if (this.shutdown.signal.aborted) return;
                const msg = error instanceof Error ? error.message : String(error);
                this.logger.warn(
                    `Delayed cache repopulation guard failed for ${templateUuid}: ${msg}`,
                );
                this.queueInvalidations(keyList);
            });
        }, delayMs);
        timer.unref();
        this.pendingTimers.add(timer);
    }
}
