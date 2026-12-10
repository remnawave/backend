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
const CACHE_OPERATION_TIMEOUT_MS = 2_000;
const MAX_PENDING_INVALIDATION_KEYS = 500;

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        return await Promise.race([
            promise,
            new Promise<never>((_, reject) => {
                timer = setTimeout(() => {
                    reject(new Error('Redis cache operation timed out'));
                }, timeoutMs);
            }),
        ]);
    } finally {
        if (timer) {
            clearTimeout(timer);
        }
    }
}

@Injectable()
export class SubscriptionTemplateCacheService implements OnModuleDestroy {
    private readonly logger = new Logger(SubscriptionTemplateCacheService.name);
    private readonly pendingInvalidationKeys = new Set<string>();
    private readonly pendingTimers = new Set<ReturnType<typeof setTimeout>>();

    constructor(private readonly rawCacheService: RawCacheService) {}

    public onModuleDestroy(): void {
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
    public async flushPendingInvalidations(): Promise<void> {
        if (this.pendingInvalidationKeys.size === 0) {
            return;
        }

        for (const key of Array.from(this.pendingInvalidationKeys)) {
            try {
                await withTimeout(this.rawCacheService.del(key), CACHE_OPERATION_TIMEOUT_MS);
                this.pendingInvalidationKeys.delete(key);
            } catch (error) {
                const message = error instanceof Error ? error.message : String(error);
                this.logger.warn(`Deferred cache invalidation failed for key ${key}: ${message}`);
                return;
            }
        }
    }

    public async invalidateTemplateCaches(params: {
        uuid: string;
        templateType: TSubscriptionTemplateType;
        names: Array<string | null | undefined>;
        externalSquadUuids?: string[];
        repopulateGuardDelayMs?: number;
    }): Promise<boolean> {
        await this.flushPendingInvalidations();

        const keys = new Set<string>();
        for (const rawName of params.names) {
            const name = rawName?.trim() || DEFAULT_TEMPLATE_NAME;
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
            for (const key of keyList) {
                if (this.pendingInvalidationKeys.size >= MAX_PENDING_INVALIDATION_KEYS) {
                    break;
                }
                this.pendingInvalidationKeys.add(key);
            }
            return false;
        }

        if (params.repopulateGuardDelayMs && params.repopulateGuardDelayMs > 0) {
            this.scheduleRepopulationGuard(params.uuid, keyList, params.repopulateGuardDelayMs);
        }

        return true;
    }

    private async deleteKeysWithRetry(templateUuid: string, keyList: string[]): Promise<boolean> {
        for (let attempt = 1; attempt <= CACHE_INVALIDATION_MAX_ATTEMPTS; attempt += 1) {
            try {
                await withTimeout(
                    Promise.all(keyList.map((key) => this.rawCacheService.del(key))),
                    CACHE_OPERATION_TIMEOUT_MS,
                );
                return true;
            } catch (error) {
                const message = error instanceof Error ? error.message : String(error);
                if (attempt < CACHE_INVALIDATION_MAX_ATTEMPTS) {
                    this.logger.warn(
                        `Cache invalidation attempt ${attempt} failed for template ${templateUuid}: ${message}`,
                    );
                    await new Promise((resolve) =>
                        setTimeout(resolve, CACHE_INVALIDATION_RETRY_DELAY_MS * attempt),
                    );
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
            void withTimeout(
                Promise.all(keyList.map((key) => this.rawCacheService.del(key))),
                CACHE_OPERATION_TIMEOUT_MS,
            ).catch((error: unknown) => {
                const msg = error instanceof Error ? error.message : String(error);
                this.logger.warn(
                    `Delayed cache repopulation guard failed for ${templateUuid}: ${msg}`,
                );
                for (const key of keyList) {
                    if (this.pendingInvalidationKeys.size < MAX_PENDING_INVALIDATION_KEYS) {
                        this.pendingInvalidationKeys.add(key);
                    }
                }
            });
        }, delayMs);
        timer.unref();
        this.pendingTimers.add(timer);
    }
}
