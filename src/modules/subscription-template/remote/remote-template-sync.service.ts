import { Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import pMap from 'p-map';

import { Injectable, Logger } from '@nestjs/common';

import { RawCacheService } from '@common/raw-cache';
import { fail, ok, TResult } from '@common/types';
import {
    ERRORS,
    INTERNAL_CACHE_KEYS,
    REMOTE_TEMPLATE_SYNC_STATUS,
    SUBSCRIPTION_TEMPLATE_TYPE,
} from '@libs/contracts/constants';

import { SubscriptionTemplateEntity } from '../entities/subscription-template.entity';
import { BaseTemplateResponseModel } from '../models/base-template.response.model';
import { SubscriptionTemplateRepository } from '../repositories/subscription-template.repository';
import { SubscriptionTemplateCacheService } from '../subscription-template-cache.service';
import {
    computeCanonicalJsonSha256,
    computeFailureBackoffNextSyncAt,
    computeNextSyncAt,
    sanitizeRemoteSyncError,
} from './remote-template-backoff.util';
import {
    MAX_REMOTE_URL_LENGTH,
    sanitizeUrlForLog,
    validateAndNormalizeRemoteTemplateUrl,
} from './remote-url.util';
import { SecureRemoteFetcherService } from './secure-remote-fetcher.service';
import { safeParseJsonObject, validateXrayJsonTemplate } from './xray-json-template.validator';

const LOCK_TTL_SECONDS = 120;
const STALE_SYNCING_MS = 150_000;
const MANUAL_SYNC_RATE_LIMIT_MAX = 5;
const MANUAL_SYNC_RATE_LIMIT_WINDOW_SECONDS = 60;
const MAX_CONCURRENT_MANUAL_SYNCS = 5;
const REDIS_OP_TIMEOUT_MS = 2_000;
const DEFAULT_BATCH_SIZE = 20;
const DEFAULT_SYNC_CONCURRENCY = 3;

export interface SyncDueTemplatesSummary {
    processed: number;
    succeeded: number;
    failed: number;
    skipped: number;
}

async function withRedisTimeout<T>(promise: Promise<T>): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
        return await Promise.race([
            promise,
            new Promise<never>((_, reject) => {
                timer = setTimeout(() => {
                    reject(new Error('Redis operation timed out'));
                }, REDIS_OP_TIMEOUT_MS);
            }),
        ]);
    } finally {
        if (timer) {
            clearTimeout(timer);
        }
    }
}

@Injectable()
export class RemoteTemplateSyncService {
    private readonly logger = new Logger(RemoteTemplateSyncService.name);
    private readonly inFlightTemplates = new Set<string>();
    private activeManualSyncs = 0;

    constructor(
        private readonly subscriptionTemplateRepository: SubscriptionTemplateRepository,
        private readonly secureRemoteFetcher: SecureRemoteFetcherService,
        private readonly rawCacheService: RawCacheService,
        private readonly cacheService: SubscriptionTemplateCacheService,
    ) {}

    public async syncDueTemplates(options?: {
        batchSize?: number;
        concurrency?: number;
    }): Promise<SyncDueTemplatesSummary> {
        const batchSize = options?.batchSize ?? DEFAULT_BATCH_SIZE;
        const concurrency = options?.concurrency ?? DEFAULT_SYNC_CONCURRENCY;
        const now = new Date();
        const staleSyncingBefore = new Date(now.getTime() - STALE_SYNCING_MS);

        const dueTemplates = await this.subscriptionTemplateRepository.findDueRemoteTemplates(
            now,
            batchSize,
            staleSyncingBefore,
        );

        const summary: SyncDueTemplatesSummary = {
            processed: dueTemplates.length,
            succeeded: 0,
            failed: 0,
            skipped: 0,
        };

        if (dueTemplates.length === 0) {
            return summary;
        }

        await pMap(
            dueTemplates,
            async (template) => {
                const result = await this.syncTemplate(template.uuid, { trigger: 'scheduled' });
                if (!result.isOk || !result.response) {
                    summary.skipped += 1;
                    return;
                }
                if (result.response.remoteStatus?.status === REMOTE_TEMPLATE_SYNC_STATUS.FAILED) {
                    summary.failed += 1;
                } else {
                    summary.succeeded += 1;
                }
            },
            { concurrency },
        );

        return summary;
    }

    public async syncTemplate(
        uuid: string,
        options: { trigger: 'manual' | 'scheduled' },
    ): Promise<TResult<BaseTemplateResponseModel | null>> {
        const initial = await this.subscriptionTemplateRepository.findByUUID(uuid);
        if (!initial) {
            return fail(ERRORS.SUBSCRIPTION_TEMPLATE_NOT_FOUND);
        }

        if (initial.templateType !== SUBSCRIPTION_TEMPLATE_TYPE.XRAY_JSON) {
            return fail(ERRORS.REMOTE_TEMPLATE_ONLY_FOR_XRAY_JSON);
        }

        if (!initial.remoteUrl) {
            return fail(ERRORS.REMOTE_TEMPLATE_NOT_CONFIGURED);
        }

        if (this.inFlightTemplates.has(uuid)) {
            return options.trigger === 'manual'
                ? fail(ERRORS.REMOTE_TEMPLATE_SYNC_IN_PROGRESS)
                : ok(null);
        }

        if (options.trigger === 'manual' && this.activeManualSyncs >= MAX_CONCURRENT_MANUAL_SYNCS) {
            return fail(ERRORS.REMOTE_TEMPLATE_SYNC_RATE_LIMITED);
        }

        if (
            options.trigger === 'scheduled' &&
            initial.remoteStatus === REMOTE_TEMPLATE_SYNC_STATUS.SYNCING &&
            initial.remoteLastCheckedAt &&
            Date.now() - initial.remoteLastCheckedAt.getTime() < STALE_SYNCING_MS
        ) {
            return ok(null);
        }

        this.inFlightTemplates.add(uuid);
        if (options.trigger === 'manual') {
            this.activeManualSyncs += 1;
        }

        const lockKey = INTERNAL_CACHE_KEYS.REMOTE_TEMPLATE_SYNC_LOCK(uuid);
        const lockToken = randomUUID();
        let hasRedisLock = false;

        try {
            if (options.trigger === 'manual') {
                const allowed = await this.checkManualSyncRateLimit(uuid);
                if (!allowed) {
                    return fail(ERRORS.REMOTE_TEMPLATE_SYNC_RATE_LIMITED);
                }
            }

            try {
                hasRedisLock = await withRedisTimeout(
                    this.rawCacheService.acquireLock(lockKey, lockToken, LOCK_TTL_SECONDS),
                );
                if (!hasRedisLock) {
                    return options.trigger === 'manual'
                        ? fail(ERRORS.REMOTE_TEMPLATE_SYNC_IN_PROGRESS)
                        : ok(null);
                }
            } catch (error) {
                const msg = error instanceof Error ? error.message : String(error);
                this.logger.warn(
                    `Redis lock unavailable for template ${uuid}, falling back to DB CAS: ${msg}`,
                );
            }

            return await this.executeSyncUnderLock(uuid, options.trigger);
        } catch {
            this.logger.error(`Unexpected error syncing remote template ${uuid}`);
            return fail(ERRORS.SYNC_REMOTE_SUBSCRIPTION_TEMPLATE_ERROR);
        } finally {
            this.inFlightTemplates.delete(uuid);
            if (options.trigger === 'manual') {
                this.activeManualSyncs = Math.max(0, this.activeManualSyncs - 1);
            }
            if (hasRedisLock) {
                try {
                    await withRedisTimeout(this.rawCacheService.releaseLock(lockKey, lockToken));
                } catch (error) {
                    const msg = error instanceof Error ? error.message : String(error);
                    this.logger.warn(`Failed to release Redis lock for template ${uuid}: ${msg}`);
                }
            }
        }
    }

    private async executeSyncUnderLock(
        uuid: string,
        trigger: 'manual' | 'scheduled',
    ): Promise<TResult<BaseTemplateResponseModel | null>> {
        // Reload fresh state after lock acquisition so ETag, revision, failure count, and due time are current.
        const candidate = await this.subscriptionTemplateRepository.findByUUID(uuid);
        if (!candidate) {
            return trigger === 'manual' ? fail(ERRORS.SUBSCRIPTION_TEMPLATE_NOT_FOUND) : ok(null);
        }
        if (candidate.templateType !== SUBSCRIPTION_TEMPLATE_TYPE.XRAY_JSON) {
            return trigger === 'manual'
                ? fail(ERRORS.REMOTE_TEMPLATE_ONLY_FOR_XRAY_JSON)
                : ok(null);
        }
        const expectedRemoteUrl = candidate.remoteUrl;
        if (!expectedRemoteUrl) {
            return trigger === 'manual' ? fail(ERRORS.REMOTE_TEMPLATE_NOT_CONFIGURED) : ok(null);
        }

        const staleSyncingBefore = new Date(Date.now() - STALE_SYNCING_MS);
        if (trigger === 'scheduled') {
            const isSyncing = candidate.remoteStatus === REMOTE_TEMPLATE_SYNC_STATUS.SYNCING;
            const isStale =
                !candidate.remoteLastCheckedAt ||
                candidate.remoteLastCheckedAt <= staleSyncingBefore;
            if (isSyncing && !isStale) {
                return ok(null);
            }
            if (
                !isSyncing &&
                candidate.remoteNextSyncAt &&
                candidate.remoteNextSyncAt.getTime() > Date.now()
            ) {
                return ok(null);
            }
        }

        const expectedRevision = candidate.remoteRevision;
        const claimedAt = new Date();

        const markSyncingResult =
            await this.subscriptionTemplateRepository.updateRemoteSyncStateIfUnchanged({
                uuid: candidate.uuid,
                expectedRemoteUrl,
                expectedRevision,
                extraWhere: {
                    OR: [
                        { remoteStatus: null },
                        { NOT: { remoteStatus: REMOTE_TEMPLATE_SYNC_STATUS.SYNCING } },
                        { remoteLastCheckedAt: null },
                        { remoteLastCheckedAt: { lte: staleSyncingBefore } },
                    ],
                    ...(trigger === 'scheduled'
                        ? {
                              AND: {
                                  OR: [
                                      { remoteStatus: REMOTE_TEMPLATE_SYNC_STATUS.SYNCING },
                                      { remoteNextSyncAt: null },
                                      { remoteNextSyncAt: { lte: claimedAt } },
                                  ],
                              },
                          }
                        : {}),
                },
                data: {
                    remoteStatus: REMOTE_TEMPLATE_SYNC_STATUS.SYNCING,
                    remoteLastCheckedAt: claimedAt,
                },
            });

        const snapshot = markSyncingResult.template;
        if (!snapshot) {
            return this.handleCasMismatch(candidate.uuid, trigger, true);
        }

        // Fence final CAS writes to this exact claim timestamp so a stalled worker whose lock/stale
        // threshold expired cannot overwrite a newer worker's commit.
        const claimFencingWhere: Prisma.SubscriptionTemplateWhereInput = {
            remoteStatus: REMOTE_TEMPLATE_SYNC_STATUS.SYNCING,
            remoteLastCheckedAt: claimedAt,
        };

        const failSync = (errorMessage: string) =>
            this.recordFailure({
                snapshot,
                expectedRemoteUrl,
                expectedRevision,
                claimFencingWhere,
                errorMessage,
                trigger,
            });

        try {
            const urlCheck = validateAndNormalizeRemoteTemplateUrl(expectedRemoteUrl);
            if (!urlCheck.ok) {
                return await failSync(urlCheck.reason);
            }

            const fetchResult = await this.secureRemoteFetcher.fetch(urlCheck.fetchUrl, {
                validatorUrl: snapshot.remoteValidatorUrl,
                etag: snapshot.remoteEtag,
                lastModified: snapshot.remoteLastModified,
            });

            if (!fetchResult.ok) {
                this.logger.warn(
                    `Remote template fetch failed for ${snapshot.uuid} (${sanitizeUrlForLog(urlCheck.fetchUrl)}): ${fetchResult.code} - ${fetchResult.message}`,
                );
                return await failSync(fetchResult.message);
            }

            const now = new Date();

            if (fetchResult.status === 304) {
                const cas304 =
                    await this.subscriptionTemplateRepository.updateRemoteSyncStateIfUnchanged({
                        uuid: snapshot.uuid,
                        expectedRemoteUrl,
                        expectedRevision,
                        extraWhere: claimFencingWhere,
                        nextSyncAt: (interval) => computeNextSyncAt(now, interval),
                        data: {
                            remoteStatus: REMOTE_TEMPLATE_SYNC_STATUS.SYNCHRONIZED,
                            remoteLastCheckedAt: now,
                            remoteLastSyncedAt: now,
                            remoteLastError: null,
                            remoteFailureCount: 0,
                        },
                    });

                if (!cas304.updated || !cas304.template) {
                    return this.handleCasMismatch(snapshot.uuid, trigger);
                }

                return ok(new BaseTemplateResponseModel(cas304.template));
            }

            const parsed = safeParseJsonObject(fetchResult.bodyText);
            if (!parsed.ok) {
                return await failSync(parsed.reason);
            }

            const validation = validateXrayJsonTemplate(parsed.value);
            if (!validation.ok) {
                return await failSync(validation.reason);
            }

            const newSha256 = computeCanonicalJsonSha256(parsed.value);
            const existingSha256 =
                snapshot.remoteContentSha256 ??
                (snapshot.templateJson ? computeCanonicalJsonSha256(snapshot.templateJson) : null);

            const contentChanged = !snapshot.templateJson || newSha256 !== existingSha256;
            const externalSquadUuids = contentChanged
                ? await this.subscriptionTemplateRepository.findExternalSquadUuidsByTemplateUuid(
                      snapshot.uuid,
                  )
                : [];

            const validatorUrl =
                (fetchResult.etag || fetchResult.lastModified) &&
                fetchResult.finalUrl.length <= MAX_REMOTE_URL_LENGTH
                    ? fetchResult.finalUrl
                    : null;
            const casSuccess =
                await this.subscriptionTemplateRepository.updateRemoteSyncStateIfUnchanged({
                    uuid: snapshot.uuid,
                    expectedRemoteUrl,
                    expectedRevision,
                    extraWhere: claimFencingWhere,
                    nextSyncAt: (interval) => computeNextSyncAt(now, interval),
                    data: {
                        remoteStatus: REMOTE_TEMPLATE_SYNC_STATUS.SYNCHRONIZED,
                        remoteLastCheckedAt: now,
                        remoteLastSyncedAt: now,
                        remoteLastError: null,
                        remoteFailureCount: 0,
                        remoteValidatorUrl: validatorUrl,
                        remoteEtag: validatorUrl ? fetchResult.etag : null,
                        remoteLastModified: validatorUrl ? fetchResult.lastModified : null,
                        remoteContentSha256: newSha256,
                        ...(contentChanged
                            ? {
                                  templateJson: parsed.value as Prisma.InputJsonValue,
                                  remoteLastContentUpdatedAt: now,
                              }
                            : {}),
                    },
                });

            if (!casSuccess.updated || !casSuccess.template) {
                this.logger.log(
                    `Discarded remote template sync result for ${snapshot.uuid}: source configuration changed or template deleted during fetch`,
                );
                return this.handleCasMismatch(snapshot.uuid, trigger);
            }

            if (contentChanged) {
                await this.cacheService.invalidateTemplateCaches({
                    uuid: casSuccess.template.uuid,
                    templateType: casSuccess.template.templateType,
                    names: [snapshot.name, casSuccess.template.name],
                    externalSquadUuids,
                    repopulateGuardDelayMs: 250,
                });
            }

            return ok(new BaseTemplateResponseModel(casSuccess.template));
        } catch {
            this.logger.error(`Unexpected error during claimed sync for ${snapshot.uuid}`);
            try {
                return await failSync(
                    'Unexpected internal error during remote template synchronization',
                );
            } catch {
                return fail(ERRORS.SYNC_REMOTE_SUBSCRIPTION_TEMPLATE_ERROR);
            }
        }
    }

    private async recordFailure(params: {
        snapshot: SubscriptionTemplateEntity;
        expectedRemoteUrl: string;
        expectedRevision: number;
        claimFencingWhere: Prisma.SubscriptionTemplateWhereInput;
        errorMessage: string;
        trigger: 'manual' | 'scheduled';
    }): Promise<TResult<BaseTemplateResponseModel | null>> {
        const now = new Date();
        const nextFailureCount = params.snapshot.remoteFailureCount + 1;
        const sanitizedError = sanitizeRemoteSyncError(params.errorMessage);
        const casFailure =
            await this.subscriptionTemplateRepository.updateRemoteSyncStateIfUnchanged({
                uuid: params.snapshot.uuid,
                expectedRemoteUrl: params.expectedRemoteUrl,
                expectedRevision: params.expectedRevision,
                extraWhere: params.claimFencingWhere,
                nextSyncAt: (interval) =>
                    computeFailureBackoffNextSyncAt(now, interval, nextFailureCount),
                data: {
                    remoteStatus: REMOTE_TEMPLATE_SYNC_STATUS.FAILED,
                    remoteLastCheckedAt: now,
                    remoteLastError: sanitizedError,
                    remoteFailureCount: nextFailureCount,
                },
            });

        if (!casFailure.updated || !casFailure.template) {
            return this.handleCasMismatch(params.snapshot.uuid, params.trigger);
        }

        return ok(new BaseTemplateResponseModel(casFailure.template));
    }

    private async handleCasMismatch(
        uuid: string,
        trigger: 'manual' | 'scheduled',
        fromClaimAttempt = false,
    ): Promise<TResult<BaseTemplateResponseModel | null>> {
        if (trigger === 'scheduled') {
            return ok(null);
        }

        const latest = await this.subscriptionTemplateRepository.findByUUID(uuid);
        if (!latest) {
            return fail(ERRORS.SUBSCRIPTION_TEMPLATE_NOT_FOUND);
        }
        if (!latest.remoteUrl) {
            return fail(ERRORS.REMOTE_TEMPLATE_NOT_CONFIGURED);
        }
        if (fromClaimAttempt && latest.remoteStatus === REMOTE_TEMPLATE_SYNC_STATUS.SYNCING) {
            return fail(ERRORS.REMOTE_TEMPLATE_SYNC_IN_PROGRESS);
        }

        return ok(new BaseTemplateResponseModel(latest));
    }

    private async checkManualSyncRateLimit(uuid: string): Promise<boolean> {
        try {
            const count = await withRedisTimeout(
                this.rawCacheService.incrementWithTtl(
                    INTERNAL_CACHE_KEYS.REMOTE_TEMPLATE_MANUAL_SYNC_RATE_LIMIT(uuid),
                    MANUAL_SYNC_RATE_LIMIT_WINDOW_SECONDS,
                ),
            );
            return count <= MANUAL_SYNC_RATE_LIMIT_MAX;
        } catch (error) {
            const msg = error instanceof Error ? error.message : String(error);
            this.logger.warn(
                `Rate limit check skipped due to Redis error for template ${uuid}: ${msg}`,
            );
            return true;
        }
    }
}
