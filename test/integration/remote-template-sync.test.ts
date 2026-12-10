import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { describe, it } from 'node:test';

import {
    CACHE_KEYS,
    ERRORS,
    REMOTE_TEMPLATE_SYNC_STATUS,
    SUBSCRIPTION_TEMPLATE_TYPE,
    TSubscriptionTemplateType,
} from '@libs/contracts/constants';
import { SubscriptionTemplateSchema } from '@libs/contracts/models';

import {
    DEFAULT_TEMPLATE_CLASH,
    DEFAULT_TEMPLATE_MIHOMO,
    DEFAULT_TEMPLATE_SINGBOX,
    DEFAULT_TEMPLATE_STASH,
    DEFAULT_TEMPLATE_XRAY_JSON,
} from '@modules/subscription-template/constants';
import { SubscriptionTemplateEntity } from '@modules/subscription-template/entities/subscription-template.entity';
import { XrayJsonGeneratorService } from '@modules/subscription-template/generators/xray-json.generator.service';
import {
    RemoteFetchResult,
    RemoteTemplateSyncService,
    SecureRemoteFetcherService,
} from '@modules/subscription-template/remote';
import {
    SubscriptionTemplateRepository,
    UpdateRemoteSyncStateCasParams,
} from '@modules/subscription-template/repositories/subscription-template.repository';
import { ResolvedProxyConfig } from '@modules/subscription-template/resolve-proxy/interfaces';
import { SubscriptionTemplateCacheService } from '@modules/subscription-template/subscription-template-cache.service';
import { SubscriptionTemplateService } from '@modules/subscription-template/subscription-template.service';

import { SyncRemoteTemplatesTask } from '@scheduler/tasks/sync-remote-templates/sync-remote-templates.task';

import { DIGNEZZZ_MOBILE_STRUCTURAL_FIXTURE } from '../fixtures/dignezzz-config-mobile.fixture';

class InMemoryTemplateRepository {
    public rows = new Map<string, SubscriptionTemplateEntity>();
    public squadLinks = new Map<string, string[]>();
    private nextPosition = 1;

    public seed(
        partial: Partial<SubscriptionTemplateEntity> & {
            name: string;
            templateType: TSubscriptionTemplateType;
        },
    ) {
        const uuid = partial.uuid ?? randomUUID();
        const now = new Date();
        const entity = new SubscriptionTemplateEntity({
            uuid,
            viewPosition: partial.viewPosition ?? this.nextPosition++,
            name: partial.name,
            tags: partial.tags ?? [],
            templateType: partial.templateType,
            templateJson: partial.templateJson ?? null,
            templateYaml: partial.templateYaml ?? null,
            remoteUrl: partial.remoteUrl ?? null,
            remoteUpdateIntervalMinutes: partial.remoteUpdateIntervalMinutes ?? null,
            remoteRevision: partial.remoteRevision ?? 0,
            remoteStatus: partial.remoteStatus ?? null,
            remoteLastCheckedAt: partial.remoteLastCheckedAt ?? null,
            remoteLastSyncedAt: partial.remoteLastSyncedAt ?? null,
            remoteLastContentUpdatedAt: partial.remoteLastContentUpdatedAt ?? null,
            remoteNextSyncAt: partial.remoteNextSyncAt ?? null,
            remoteEtag: partial.remoteEtag ?? null,
            remoteLastModified: partial.remoteLastModified ?? null,
            remoteContentSha256: partial.remoteContentSha256 ?? null,
            remoteLastError: partial.remoteLastError ?? null,
            remoteFailureCount: partial.remoteFailureCount ?? 0,
            createdAt: partial.createdAt ?? now,
            updatedAt: partial.updatedAt ?? now,
        });
        this.rows.set(uuid, entity);
        return entity;
    }

    async findByUUID(uuid: string): Promise<SubscriptionTemplateEntity | null> {
        const row = this.rows.get(uuid);
        return row ? new SubscriptionTemplateEntity({ ...row }) : null;
    }

    async getAllTemplates(withContent = true): Promise<SubscriptionTemplateEntity[]> {
        return [...this.rows.values()]
            .sort((a, b) => a.viewPosition - b.viewPosition)
            .map(
                (r) =>
                    new SubscriptionTemplateEntity({
                        ...r,
                        ...(withContent
                            ? {}
                            : { templateJson: undefined, templateYaml: undefined }),
                    }),
            );
    }

    async create(entity: SubscriptionTemplateEntity): Promise<SubscriptionTemplateEntity> {
        return this.seed({
            ...entity,
            name: entity.name,
            templateType: entity.templateType,
        });
    }

    async update(
        partial: Partial<SubscriptionTemplateEntity> & {
            uuid: string;
            incrementRemoteRevision?: boolean;
        },
    ): Promise<SubscriptionTemplateEntity> {
        const existing = this.rows.get(partial.uuid);
        if (!existing) throw new Error('Not found');
        const { incrementRemoteRevision, ...rest } = partial;
        const updated = new SubscriptionTemplateEntity({
            ...existing,
            ...Object.fromEntries(Object.entries(rest).filter(([, v]) => v !== undefined)),
            ...(incrementRemoteRevision ? { remoteRevision: existing.remoteRevision + 1 } : {}),
            updatedAt: new Date(),
        });
        this.rows.set(partial.uuid, updated);
        return new SubscriptionTemplateEntity({ ...updated });
    }

    async reorderMany(items: Array<{ uuid: string; viewPosition: number }>): Promise<boolean> {
        for (const item of items) {
            const existing = this.rows.get(item.uuid);
            if (existing) {
                existing.viewPosition = item.viewPosition;
            }
        }
        return true;
    }

    async findAllTags(): Promise<string[]> {
        return [...new Set([...this.rows.values()].flatMap((r) => r.tags))].sort();
    }

    async setTags(uuid: string, tags: string[]): Promise<string[]> {
        const existing = this.rows.get(uuid);
        if (!existing) throw new Error('Not found');
        existing.tags = tags;
        return tags;
    }

    async deleteByUUID(uuid: string): Promise<boolean> {
        return this.rows.delete(uuid);
    }

    async getTemplateByNameAndTypeOrGetDefault(
        name: string,
        type: TSubscriptionTemplateType,
    ): Promise<SubscriptionTemplateEntity | null> {
        const exact = [...this.rows.values()].find(
            (r) => r.name === name && r.templateType === type,
        );
        if (exact) return new SubscriptionTemplateEntity({ ...exact });
        const def = [...this.rows.values()].find(
            (r) => r.name === 'Default' && r.templateType === type,
        );
        return def ? new SubscriptionTemplateEntity({ ...def }) : null;
    }

    async findDueRemoteTemplates(
        now: Date,
        limit: number,
        staleSyncingBefore: Date,
    ): Promise<SubscriptionTemplateEntity[]> {
        return [...this.rows.values()]
            .filter((r) => {
                if (r.templateType !== SUBSCRIPTION_TEMPLATE_TYPE.XRAY_JSON || !r.remoteUrl) {
                    return false;
                }
                if (r.remoteStatus === REMOTE_TEMPLATE_SYNC_STATUS.SYNCING) {
                    return !r.remoteLastCheckedAt || r.remoteLastCheckedAt <= staleSyncingBefore;
                }
                return r.remoteNextSyncAt === null || r.remoteNextSyncAt <= now;
            })
            .slice(0, limit)
            .map((r) => new SubscriptionTemplateEntity({ ...r }));
    }

    async updateRemoteSyncStateIfUnchanged(
        params: UpdateRemoteSyncStateCasParams,
    ): Promise<{ updated: boolean; template: SubscriptionTemplateEntity | null }> {
        const row = this.rows.get(params.uuid);
        if (!row) return { updated: false, template: null };
        if (
            row.remoteUrl !== params.expectedRemoteUrl ||
            row.remoteRevision !== params.expectedRevision
        ) {
            return { updated: false, template: null };
        }
        if (params.extraWhere) {
            const extra = params.extraWhere as {
                remoteStatus?: string;
                remoteLastCheckedAt?: Date;
                OR?: Array<{ remoteLastCheckedAt?: { lte?: Date } }>;
            };
            if (extra.remoteStatus !== undefined && row.remoteStatus !== extra.remoteStatus) {
                return { updated: false, template: null };
            }
            if (
                extra.remoteLastCheckedAt !== undefined &&
                row.remoteLastCheckedAt?.getTime() !== extra.remoteLastCheckedAt.getTime()
            ) {
                return { updated: false, template: null };
            }
            if (extra.OR && row.remoteStatus === REMOTE_TEMPLATE_SYNC_STATUS.SYNCING) {
                const threshold = extra.OR.find((item) => item.remoteLastCheckedAt?.lte)
                    ?.remoteLastCheckedAt?.lte;
                if (row.remoteLastCheckedAt && threshold && row.remoteLastCheckedAt > threshold) {
                    return { updated: false, template: null };
                }
            }
        }

        const updated = new SubscriptionTemplateEntity({
            ...row,
            ...Object.fromEntries(
                Object.entries(params.data as Record<string, unknown>).filter(
                    ([, v]) => v !== undefined,
                ),
            ),
            updatedAt: new Date(),
        });
        this.rows.set(params.uuid, updated);
        return { updated: true, template: new SubscriptionTemplateEntity({ ...updated }) };
    }

    async findExternalSquadUuidsByTemplateUuid(templateUuid: string): Promise<string[]> {
        return this.squadLinks.get(templateUuid) ?? [];
    }
}

class InMemoryRawCache {
    public store = new Map<string, unknown>();
    public locks = new Map<string, string>();
    public counters = new Map<string, number>();
    public deletedKeys: string[] = [];
    public failDel = false;
    public failLocks = false;

    async get<T>(key: string): Promise<T | null> {
        return (this.store.get(key) as T | undefined) ?? null;
    }

    async set(key: string, value: unknown): Promise<void> {
        this.store.set(key, value);
    }

    async del(key: string): Promise<void> {
        if (this.failDel) {
            throw new Error('Redis connection refused');
        }
        this.deletedKeys.push(key);
        this.store.delete(key);
    }

    async incrementWithTtl(key: string): Promise<number> {
        const next = (this.counters.get(key) ?? 0) + 1;
        this.counters.set(key, next);
        return next;
    }

    async acquireLock(key: string, token: string): Promise<boolean> {
        if (this.failLocks) {
            throw new Error('Redis lock down');
        }
        if (this.locks.has(key)) return false;
        this.locks.set(key, token);
        return true;
    }

    async releaseLock(key: string, token: string): Promise<boolean> {
        if (this.failLocks) return false;
        if (this.locks.get(key) === token) {
            this.locks.delete(key);
            return true;
        }
        return false;
    }
}

function createSampleHost(
    overrides: Partial<
        Pick<ResolvedProxyConfig, 'finalRemark' | 'clientOverrides' | 'metadata'>
    > = {},
): ResolvedProxyConfig {
    return {
        finalRemark: 'NL-1',
        address: 'nl1.example.com',
        port: 443,
        protocol: 'vless',
        protocolOptions: {
            id: '11111111-1111-4111-8111-111111111111',
            encryption: 'none',
            flow: 'xtls-rprx-vision',
        },
        transport: 'tcp',
        transportOptions: {
            header: null,
        },
        security: 'reality',
        securityOptions: {
            fingerprint: 'chrome',
            publicKey: 'pk-test',
            shortId: 'abcd',
            serverName: 'example.com',
            spiderX: null,
            mldsa65Verify: null,
        },
        streamOverrides: {
            finalMask: null,
            sockopt: null,
        },
        mux: null,
        clientOverrides: {
            shuffleHost: false,
            mihomoX25519: false,
            mihomoIpVersion: null,
            serverDescription: null,
            xrayJsonTemplate: null,
            mapper: {},
        },
        metadata: {
            uuid: '22222222-2222-4222-8222-222222222222',
            tags: ['NL'],
            excludeFromSubscriptionTypes: [],
            inboundTag: 'VLESS_TCP',
            configProfileUuid: null,
            configProfileInboundUuid: null,
            isDisabled: false,
            isHidden: false,
            viewPosition: 1,
            remark: 'NL-1',
            vlessRouteId: null,
            rawInbound: null,
        },
        ...overrides,
    };
}

function createTestHarness(
    fetchImpl: (
        url: string,
        opts?: { etag?: string | null; lastModified?: string | null },
    ) => Promise<RemoteFetchResult>,
) {
    const repo = new InMemoryTemplateRepository();
    const cache = new InMemoryRawCache();
    const fetcher = {
        fetch: fetchImpl,
    } as unknown as SecureRemoteFetcherService;
    const cacheService = new SubscriptionTemplateCacheService(cache as never);
    const syncService = new RemoteTemplateSyncService(
        repo as unknown as SubscriptionTemplateRepository,
        fetcher,
        cache as never,
        cacheService,
    );
    const templateService = new SubscriptionTemplateService(
        repo as unknown as SubscriptionTemplateRepository,
        cache as never,
        cacheService,
        syncService,
    );
    const generator = new XrayJsonGeneratorService(templateService);
    const task = new SyncRemoteTemplatesTask(syncService);

    return { repo, cache, syncService, templateService, generator, task };
}

describe('Remote Subscription Templates integration & regression', () => {
    it('completes full lifecycle: connect, sync DigneZzZ fixture, 304, unchanged 200, failure preserving last-known-good, and subscription generation', async () => {
        let mode: 'dignezzz' | '304' | 'same200' | 'down' | 'invalid-json' = 'dignezzz';
        const seenConditionals: Array<{ etag?: string | null; lastModified?: string | null }> = [];

        const { repo, cache, templateService, generator, task } = createTestHarness(
            async (url, opts) => {
                assert.equal(
                    url,
                    'https://raw.githubusercontent.com/DigneZzZ/routing/main/v2ray/config-mobile.json',
                );
                seenConditionals.push({ etag: opts?.etag, lastModified: opts?.lastModified });

                if (mode === '304') {
                    return {
                        ok: true,
                        status: 304,
                        etag: '"etag-1"',
                        lastModified: 'Wed, 01 Jan 2025 00:00:00 GMT',
                        finalUrl: url,
                    };
                }
                if (mode === 'down') {
                    return {
                        ok: false,
                        code: 'HTTP_ERROR',
                        httpStatus: 503,
                        message: 'Remote server responded with HTTP 503',
                    };
                }
                if (mode === 'invalid-json') {
                    return {
                        ok: true,
                        status: 200,
                        bodyText: '<html>502 Bad Gateway</html>',
                        etag: '"bad-etag"',
                        lastModified: null,
                        finalUrl: url,
                    };
                }
                return {
                    ok: true,
                    status: 200,
                    bodyText: JSON.stringify(DIGNEZZZ_MOBILE_STRUCTURAL_FIXTURE),
                    etag: '"etag-1"',
                    lastModified: 'Wed, 01 Jan 2025 00:00:00 GMT',
                    finalUrl: url,
                };
            },
        );

        const tpl = repo.seed({
            name: 'Default',
            templateType: SUBSCRIPTION_TEMPLATE_TYPE.XRAY_JSON,
            templateJson: DEFAULT_TEMPLATE_XRAY_JSON,
        });

        // Pre-warm both template caches
        await cache.set(
            CACHE_KEYS.SUBSCRIPTION_TEMPLATE('Default', 'XRAY_JSON'),
            DEFAULT_TEMPLATE_XRAY_JSON,
        );
        await cache.set(CACHE_KEYS.XRAY_JSON_TEMPLATE(tpl.uuid), { v: DEFAULT_TEMPLATE_XRAY_JSON });

        // 1. Connect remote source: preserves existing DEFAULT_TEMPLATE_XRAY_JSON until sync succeeds
        const configured = await templateService.updateTemplate(
            tpl.uuid,
            undefined,
            undefined,
            undefined,
            {
                url: 'https://github.com/DigneZzZ/routing/blob/main/v2ray/config-mobile.json',
                updateIntervalMinutes: 360,
            },
        );
        assert.equal(configured.isOk, true);
        if (configured.isOk) {
            assert.deepEqual(configured.response.templateJson, DEFAULT_TEMPLATE_XRAY_JSON);
            assert.equal(configured.response.remoteStatus?.status, 'PENDING');
            assert.equal(SubscriptionTemplateSchema.safeParse(configured.response).success, true);
        }

        // Manual edit while in remote mode must be rejected
        const manualAttempt = await templateService.updateTemplate(
            tpl.uuid,
            undefined,
            { outbounds: [] },
            undefined,
        );
        assert.equal(manualAttempt.isOk, false);
        if (!manualAttempt.isOk) {
            assert.equal(manualAttempt.code, ERRORS.REMOTE_TEMPLATE_CANNOT_BE_EDITED_MANUALLY.code);
        }

        // 2. Scheduled sync loads DigneZzZ fixture and invalidates both caches
        await task.handleCron();
        const afterFirstSync = await repo.findByUUID(tpl.uuid);
        assert.ok(afterFirstSync);
        assert.equal(afterFirstSync.remoteStatus, 'SYNCHRONIZED');
        assert.deepEqual(afterFirstSync.templateJson, DIGNEZZZ_MOBILE_STRUCTURAL_FIXTURE);
        assert.equal(afterFirstSync.remoteEtag, '"etag-1"');
        assert.ok(afterFirstSync.remoteLastContentUpdatedAt);
        assert.ok(
            cache.deletedKeys.includes(CACHE_KEYS.SUBSCRIPTION_TEMPLATE('Default', 'XRAY_JSON')),
        );
        assert.ok(cache.deletedKeys.includes(CACHE_KEYS.XRAY_JSON_TEMPLATE(tpl.uuid)));

        // 3. Verify XrayJsonGeneratorService generates valid personal config using synced DigneZzZ template
        const generatedRaw = await generator.generateConfig({
            hosts: [createSampleHost()],
            isExtendedClient: false,
            mapperContext: {},
        });
        const generated = JSON.parse(generatedRaw) as Array<Record<string, unknown>>;
        assert.equal(generated.length, 1);
        const cfg = generated[0];
        assert.deepEqual(cfg.dns, DIGNEZZZ_MOBILE_STRUCTURAL_FIXTURE.dns);
        assert.deepEqual(cfg.routing, DIGNEZZZ_MOBILE_STRUCTURAL_FIXTURE.routing);
        assert.deepEqual(cfg.inbounds, DIGNEZZZ_MOBILE_STRUCTURAL_FIXTURE.inbounds);
        assert.deepEqual(cfg.policy, DIGNEZZZ_MOBILE_STRUCTURAL_FIXTURE.policy);
        const outbounds = cfg.outbounds as Array<{ tag: string; protocol: string }>;
        assert.equal(outbounds[0].tag, 'proxy');
        assert.equal(outbounds[0].protocol, 'vless');
        assert.equal(outbounds[1].tag, 'direct');
        assert.equal(outbounds[2].tag, 'block');

        // 4. Conditional 304 Not Modified -> no content overwrite, no cache invalidation
        cache.deletedKeys = [];
        const prevContentUpdatedAt = afterFirstSync.remoteLastContentUpdatedAt!.getTime();
        mode = '304';
        const res304 = await templateService.syncRemoteTemplate(tpl.uuid);
        assert.equal(res304.isOk, true);
        assert.equal(seenConditionals[1].etag, '"etag-1"');
        assert.equal(seenConditionals[1].lastModified, 'Wed, 01 Jan 2025 00:00:00 GMT');
        assert.equal(cache.deletedKeys.length, 0);
        const after304 = await repo.findByUUID(tpl.uuid);
        assert.equal(after304?.remoteLastContentUpdatedAt?.getTime(), prevContentUpdatedAt);

        // 5. HTTP 200 with identical JSON -> no cache invalidation, no contentUpdatedAt change
        mode = 'same200';
        const resSame200 = await templateService.syncRemoteTemplate(tpl.uuid);
        assert.equal(resSame200.isOk, true);
        assert.equal(cache.deletedKeys.length, 0);
        const afterSame200 = await repo.findByUUID(tpl.uuid);
        assert.equal(afterSame200?.remoteLastContentUpdatedAt?.getTime(), prevContentUpdatedAt);

        // 6. Failure (503 & invalid HTML) -> last-known-good preserved, old ETag preserved, subscription keeps working
        mode = 'down';
        const resFail1 = await templateService.syncRemoteTemplate(tpl.uuid);
        assert.equal(resFail1.isOk, true);
        if (resFail1.isOk) {
            assert.equal(resFail1.response.remoteStatus?.status, 'FAILED');
            assert.match(resFail1.response.remoteStatus?.lastError ?? '', /503/);
            assert.deepEqual(resFail1.response.templateJson, DIGNEZZZ_MOBILE_STRUCTURAL_FIXTURE);
        }

        mode = 'invalid-json';
        const resFail2 = await templateService.syncRemoteTemplate(tpl.uuid);
        assert.equal(resFail2.isOk, true);
        const afterFails = await repo.findByUUID(tpl.uuid);
        assert.equal(afterFails?.remoteEtag, '"etag-1"'); // Never overwritten with "bad-etag"
        assert.equal(afterFails?.remoteFailureCount, 2);
        assert.deepEqual(afterFails?.templateJson, DIGNEZZZ_MOBILE_STRUCTURAL_FIXTURE);

        // Subscription still generates cleanly during upstream outage!
        const generatedDuringOutage = JSON.parse(
            await generator.generateConfig({
                hosts: [createSampleHost()],
                isExtendedClient: false,
                mapperContext: {},
            }),
        ) as Array<{ outbounds: Array<{ tag: string }> }>;
        assert.equal(generatedDuringOutage[0].outbounds[0].tag, 'proxy');
    });

    it('discards stale in-flight sync when URL changes, remote mode is disabled, or template is deleted', async () => {
        let resolveFirstFetch!: (res: RemoteFetchResult) => void;
        let fetchCount = 0;

        const { repo, syncService, templateService } = createTestHarness(async (url) => {
            fetchCount += 1;
            if (fetchCount === 1) {
                return new Promise<RemoteFetchResult>((resolve) => {
                    resolveFirstFetch = resolve;
                });
            }
            return {
                ok: true,
                status: 200,
                bodyText: JSON.stringify({
                    outbounds: [{ tag: 'direct', protocol: 'freedom' }],
                }),
                etag: '"v2"',
                lastModified: null,
                finalUrl: url,
            };
        });

        const tpl = repo.seed({
            name: 'Named',
            templateType: SUBSCRIPTION_TEMPLATE_TYPE.XRAY_JSON,
            templateJson: DEFAULT_TEMPLATE_XRAY_JSON,
            remoteUrl: 'https://example.com/old.json',
            remoteUpdateIntervalMinutes: 60,
            remoteRevision: 1,
            remoteStatus: REMOTE_TEMPLATE_SYNC_STATUS.PENDING,
            remoteEtag: '"old-etag"',
            remoteNextSyncAt: new Date(0),
        });

        // Start sync #1 (hangs in fetch)
        const sync1Promise = syncService.syncTemplate(tpl.uuid, { trigger: 'scheduled' });
        await new Promise((r) => setTimeout(r, 10));

        // Change URL while fetch #1 is in flight -> bumps revision and resets ETag
        const changed = await templateService.updateTemplate(
            tpl.uuid,
            undefined,
            undefined,
            undefined,
            { url: 'https://example.com/new.json', updateIntervalMinutes: 60 },
        );
        assert.equal(changed.isOk, true);
        const midRow = await repo.findByUUID(tpl.uuid);
        assert.equal(midRow?.remoteRevision, 2);
        assert.equal(midRow?.remoteEtag, null);

        // Complete fetch #1 with stale data -> MUST be discarded!
        resolveFirstFetch({
            ok: true,
            status: 200,
            bodyText: JSON.stringify({
                outbounds: [{ tag: 'stale-tag', protocol: 'freedom' }],
            }),
            etag: '"stale-etag"',
            lastModified: null,
            finalUrl: 'https://example.com/old.json',
        });
        await sync1Promise;

        const afterStale = await repo.findByUUID(tpl.uuid);
        assert.deepEqual(afterStale?.templateJson, DEFAULT_TEMPLATE_XRAY_JSON);
        assert.equal(afterStale?.remoteEtag, null);

        // Now sync #2 fetches new URL, succeeds, then disable remote mode -> last-known-good kept & editable
        await syncService.syncTemplate(tpl.uuid, { trigger: 'manual' });
        const disabled = await templateService.updateTemplate(
            tpl.uuid,
            undefined,
            undefined,
            undefined,
            null,
        );
        assert.equal(disabled.isOk, true);
        if (disabled.isOk) {
            assert.equal(disabled.response.remoteSource, null);
            assert.equal(disabled.response.remoteStatus, null);
            assert.deepEqual(disabled.response.templateJson, {
                outbounds: [{ tag: 'direct', protocol: 'freedom' }],
            });
        }

        // Manual edit now succeeds
        const manualEdit = await templateService.updateTemplate(
            tpl.uuid,
            undefined,
            DEFAULT_TEMPLATE_XRAY_JSON,
            undefined,
        );
        assert.equal(manualEdit.isOk, true);

        // Delete while fetch in flight
        fetchCount = 0;
        await templateService.updateTemplate(tpl.uuid, undefined, undefined, undefined, {
            url: 'https://example.com/delete-during-fetch.json',
            updateIntervalMinutes: 60,
        });
        const deleteSyncPromise = syncService.syncTemplate(tpl.uuid, { trigger: 'scheduled' });
        await new Promise((r) => setTimeout(r, 10));
        await templateService.deleteTemplate(tpl.uuid);
        resolveFirstFetch({
            ok: true,
            status: 200,
            bodyText: JSON.stringify(DIGNEZZZ_MOBILE_STRUCTURAL_FIXTURE),
            etag: null,
            lastModified: null,
            finalUrl: 'https://example.com/delete-during-fetch.json',
        });
        const deletedRes = await deleteSyncPromise;
        assert.equal(deletedRes.isOk, true);
        assert.equal(await repo.findByUUID(tpl.uuid), null);
    });

    it('handles concurrency, manual rate limiting, scheduler multi-worker lock, stale SYNCING recovery, and Redis outages', async () => {
        let releaseFetch!: () => void;
        let fetches = 0;

        const { repo, cache, syncService, templateService, task } = createTestHarness(
            async (url) => {
                fetches += 1;
                if (fetches === 1) {
                    await new Promise<void>((resolve) => {
                        releaseFetch = resolve;
                    });
                }
                return {
                    ok: true,
                    status: 200,
                    bodyText: JSON.stringify(DIGNEZZZ_MOBILE_STRUCTURAL_FIXTURE),
                    etag: '"ok"',
                    lastModified: null,
                    finalUrl: url,
                };
            },
        );

        const tpl = repo.seed({
            name: 'Concurrent',
            templateType: SUBSCRIPTION_TEMPLATE_TYPE.XRAY_JSON,
            templateJson: DEFAULT_TEMPLATE_XRAY_JSON,
            remoteUrl: 'https://example.com/concurrent.json',
            remoteUpdateIntervalMinutes: 60,
            remoteRevision: 1,
            remoteStatus: REMOTE_TEMPLATE_SYNC_STATUS.PENDING,
            remoteNextSyncAt: new Date(0),
        });

        // Concurrent multi-worker sync across TWO separate RemoteTemplateSyncService instances
        // sharing one Redis cache (verifies no permanent inFlightTemplates leak on Redis lock contention)
        const syncServiceWorker2 = new RemoteTemplateSyncService(
            repo as unknown as SubscriptionTemplateRepository,
            {
                fetch: async (url: string) => ({
                    ok: true,
                    status: 200,
                    bodyText: JSON.stringify(DIGNEZZZ_MOBILE_STRUCTURAL_FIXTURE),
                    etag: '"worker2"',
                    lastModified: null,
                    finalUrl: url,
                }),
            } as unknown as SecureRemoteFetcherService,
            cache as never,
            new SubscriptionTemplateCacheService(cache as never),
        );

        const p1 = syncService.syncTemplate(tpl.uuid, { trigger: 'manual' });
        await new Promise((r) => setTimeout(r, 5));
        const p2 = syncService.syncTemplate(tpl.uuid, { trigger: 'manual' });
        const p3 = syncServiceWorker2.syncTemplate(tpl.uuid, { trigger: 'scheduled' });
        const p4 = syncServiceWorker2.syncTemplate(tpl.uuid, { trigger: 'manual' });
        const [res2, res3, res4] = await Promise.all([p2, p3, p4]);
        assert.equal(res2.isOk, false);
        if (!res2.isOk) {
            assert.equal(res2.code, ERRORS.REMOTE_TEMPLATE_SYNC_IN_PROGRESS.code);
        }
        assert.equal(res3.isOk, true);
        if (res3.isOk) assert.equal(res3.response, null);
        assert.equal(res4.isOk, false);
        if (!res4.isOk) {
            assert.equal(res4.code, ERRORS.REMOTE_TEMPLATE_SYNC_IN_PROGRESS.code);
        }
        releaseFetch();
        await p1;
        assert.equal(fetches, 1);

        // Verify worker 2 was NOT poisoned by leaked inFlightTemplates after Redis lock contention
        const afterUnlockWorker2 = await syncServiceWorker2.syncTemplate(tpl.uuid, {
            trigger: 'scheduled',
        });
        assert.equal(afterUnlockWorker2.isOk, true);
        if (afterUnlockWorker2.isOk) {
            assert.ok(afterUnlockWorker2.response);
            assert.equal(afterUnlockWorker2.response.remoteStatus?.status, 'SYNCHRONIZED');
        }

        // Stale worker fencing: Worker A stalls, row is reclaimed by Worker B with newer claimedAt,
        // Worker A resumes with stale payload and MUST NOT overwrite Worker B's commit!
        let releaseStaleWorker!: (res: RemoteFetchResult) => void;
        const staleWorker = new RemoteTemplateSyncService(
            repo as unknown as SubscriptionTemplateRepository,
            {
                fetch: async () =>
                    new Promise<RemoteFetchResult>((resolve) => {
                        releaseStaleWorker = resolve;
                    }),
            } as unknown as SecureRemoteFetcherService,
            cache as never,
            new SubscriptionTemplateCacheService(cache as never),
        );
        const fencedTpl = repo.seed({
            name: 'Fenced',
            templateType: SUBSCRIPTION_TEMPLATE_TYPE.XRAY_JSON,
            templateJson: DEFAULT_TEMPLATE_XRAY_JSON,
            remoteUrl: 'https://example.com/fenced.json',
            remoteUpdateIntervalMinutes: 60,
            remoteRevision: 1,
            remoteStatus: REMOTE_TEMPLATE_SYNC_STATUS.PENDING,
            remoteNextSyncAt: new Date(0),
        });
        const stalePromise = staleWorker.syncTemplate(fencedTpl.uuid, { trigger: 'scheduled' });
        await new Promise((r) => setTimeout(r, 10));
        // Simulate lock TTL expiry + stale threshold expiry
        cache.locks.clear();
        const fencedRow = repo.rows.get(fencedTpl.uuid)!;
        fencedRow.remoteLastCheckedAt = new Date(Date.now() - 200_000);
        // Worker B reclaims and commits fresh content
        await syncServiceWorker2.syncTemplate(fencedTpl.uuid, { trigger: 'scheduled' });
        // Stale Worker A finally finishes with different outdated JSON
        releaseStaleWorker({
            ok: true,
            status: 200,
            bodyText: JSON.stringify({
                outbounds: [{ tag: 'outdated-stale', protocol: 'freedom' }],
            }),
            etag: '"stale"',
            lastModified: null,
            finalUrl: 'https://example.com/fenced.json',
        });
        await stalePromise;
        const fencedFinal = await repo.findByUUID(fencedTpl.uuid);
        assert.deepEqual(fencedFinal?.templateJson, DIGNEZZZ_MOBILE_STRUCTURAL_FIXTURE);
        assert.equal(fencedFinal?.remoteEtag, '"worker2"');

        // Stale SYNCING row recovery after crash/restart
        const staleTpl = repo.seed({
            name: 'StaleWorker',
            templateType: SUBSCRIPTION_TEMPLATE_TYPE.XRAY_JSON,
            templateJson: DEFAULT_TEMPLATE_XRAY_JSON,
            remoteUrl: 'https://example.com/stale.json',
            remoteUpdateIntervalMinutes: 60,
            remoteRevision: 1,
            remoteStatus: REMOTE_TEMPLATE_SYNC_STATUS.SYNCING,
            remoteLastCheckedAt: new Date(Date.now() - 200_000),
            remoteNextSyncAt: new Date(Date.now() + 600_000),
        });
        await task.handleCron();
        const recovered = await repo.findByUUID(staleTpl.uuid);
        assert.equal(recovered?.remoteStatus, REMOTE_TEMPLATE_SYNC_STATUS.SYNCHRONIZED);
        assert.deepEqual(recovered?.templateJson, DIGNEZZZ_MOBILE_STRUCTURAL_FIXTURE);

        // Redis outage during post-commit cache invalidation does NOT fail or lose DB commit
        cache.failDel = true;
        cache.failLocks = true;
        await repo.update({
            uuid: staleTpl.uuid,
            remoteContentSha256: 'force-change',
        });
        const resDuringRedisOutage = await templateService.syncRemoteTemplate(staleTpl.uuid);
        assert.equal(resDuringRedisOutage.isOk, true);
        const committedDuringOutage = await repo.findByUUID(staleTpl.uuid);
        assert.equal(committedDuringOutage?.remoteStatus, REMOTE_TEMPLATE_SYNC_STATUS.SYNCHRONIZED);
        assert.notEqual(committedDuringOutage?.remoteContentSha256, 'force-change');
        cache.failDel = false;
        cache.failLocks = false;

        // Initial connect failure preserves initial templateJson, keeps remoteLastSyncedAt null,
        // and subsequent recovery sends old ETag (when present) and clears error
        let failFirst = true;
        const recoveryHarness = createTestHarness(async (url) => {
            if (failFirst) {
                return { ok: false, code: 'TIMEOUT', message: 'Remote template request timed out' };
            }
            return {
                ok: true,
                status: 200,
                bodyText: JSON.stringify(DIGNEZZZ_MOBILE_STRUCTURAL_FIXTURE),
                etag: '"recovered"',
                lastModified: null,
                finalUrl: url,
            };
        });
        const freshTpl = recoveryHarness.repo.seed({
            name: 'FreshFail',
            templateType: SUBSCRIPTION_TEMPLATE_TYPE.XRAY_JSON,
            templateJson: DEFAULT_TEMPLATE_XRAY_JSON,
        });
        await recoveryHarness.templateService.updateTemplate(
            freshTpl.uuid,
            undefined,
            undefined,
            undefined,
            { url: 'https://example.com/fresh.json', updateIntervalMinutes: 60 },
        );
        const initFailRes = await recoveryHarness.templateService.syncRemoteTemplate(freshTpl.uuid);
        assert.equal(initFailRes.isOk, true);
        const failedRow = await recoveryHarness.repo.findByUUID(freshTpl.uuid);
        assert.equal(failedRow?.remoteLastSyncedAt, null);
        assert.equal(failedRow?.remoteLastContentUpdatedAt, null);
        assert.equal(failedRow?.remoteFailureCount, 1);
        assert.deepEqual(failedRow?.templateJson, DEFAULT_TEMPLATE_XRAY_JSON);

        failFirst = false;
        await recoveryHarness.templateService.syncRemoteTemplate(freshTpl.uuid);
        const recoveredRow = await recoveryHarness.repo.findByUUID(freshTpl.uuid);
        assert.equal(recoveredRow?.remoteStatus, REMOTE_TEMPLATE_SYNC_STATUS.SYNCHRONIZED);
        assert.equal(recoveredRow?.remoteFailureCount, 0);
        assert.equal(recoveredRow?.remoteLastError, null);
        assert.deepEqual(recoveredRow?.templateJson, DIGNEZZZ_MOBILE_STRUCTURAL_FIXTURE);

        // Interval-only update does not bump remoteRevision or strand SYNCING
        const beforeInterval = await recoveryHarness.repo.findByUUID(freshTpl.uuid);
        const revBefore = beforeInterval?.remoteRevision ?? 0;
        await recoveryHarness.templateService.updateTemplate(
            freshTpl.uuid,
            undefined,
            undefined,
            undefined,
            { url: 'https://example.com/fresh.json', updateIntervalMinutes: 720 },
        );
        const afterInterval = await recoveryHarness.repo.findByUUID(freshTpl.uuid);
        assert.equal(afterInterval?.remoteRevision, revBefore);
        assert.equal(afterInterval?.remoteUpdateIntervalMinutes, 720);

        // Manual sync rate limit (>5 requests in 60s returns 429)
        cache.counters.clear();
        for (let i = 0; i < 5; i += 1) {
            const okRes = await templateService.syncRemoteTemplate(tpl.uuid);
            assert.equal(okRes.isOk, true);
        }
        const rateLimited = await templateService.syncRemoteTemplate(tpl.uuid);
        assert.equal(rateLimited.isOk, false);
        if (!rateLimited.isOk) {
            assert.equal(rateLimited.code, ERRORS.REMOTE_TEMPLATE_SYNC_RATE_LIMITED.code);
        }
    });

    it('preserves regressions across manual templates, non-XRAY types, external squads, host overrides, renames, and Remnawave Injector', async () => {
        const { repo, cache, templateService, generator } = createTestHarness(async (url) => ({
            ok: true,
            status: 200,
            bodyText: JSON.stringify(DIGNEZZZ_MOBILE_STRUCTURAL_FIXTURE),
            etag: null,
            lastModified: null,
            finalUrl: url,
        }));

        const defXray = repo.seed({
            name: 'Default',
            templateType: SUBSCRIPTION_TEMPLATE_TYPE.XRAY_JSON,
            templateJson: DEFAULT_TEMPLATE_XRAY_JSON,
        });
        const squadXray = repo.seed({
            name: 'SquadMobile',
            templateType: SUBSCRIPTION_TEMPLATE_TYPE.XRAY_JSON,
            templateJson: DIGNEZZZ_MOBILE_STRUCTURAL_FIXTURE,
        });
        repo.squadLinks.set(squadXray.uuid, ['squad-1']);

        const singbox = repo.seed({
            name: 'Default',
            templateType: SUBSCRIPTION_TEMPLATE_TYPE.SINGBOX,
            templateJson: DEFAULT_TEMPLATE_SINGBOX,
        });
        const mihomo = repo.seed({
            name: 'Default',
            templateType: SUBSCRIPTION_TEMPLATE_TYPE.MIHOMO,
            templateYaml: DEFAULT_TEMPLATE_MIHOMO,
        });
        const clash = repo.seed({
            name: 'Default',
            templateType: SUBSCRIPTION_TEMPLATE_TYPE.CLASH,
            templateYaml: DEFAULT_TEMPLATE_CLASH,
        });
        const stash = repo.seed({
            name: 'Default',
            templateType: SUBSCRIPTION_TEMPLATE_TYPE.STASH,
            templateYaml: DEFAULT_TEMPLATE_STASH,
        });

        // Reject remote mode on non-XRAY_JSON types
        for (const nonXray of [singbox, mihomo, clash, stash]) {
            const res = await templateService.updateTemplate(
                nonXray.uuid,
                undefined,
                undefined,
                undefined,
                { url: 'https://example.com/a.json', updateIntervalMinutes: 60 },
            );
            assert.equal(res.isOk, false);
            if (!res.isOk) {
                assert.equal(res.code, ERRORS.REMOTE_TEMPLATE_ONLY_FOR_XRAY_JSON.code);
            }
        }

        // Manual YAML / JSON updates still work without remoteSource
        assert.equal(
            (
                await templateService.updateTemplate(
                    singbox.uuid,
                    undefined,
                    DEFAULT_TEMPLATE_SINGBOX,
                    undefined,
                )
            ).isOk,
            true,
        );
        assert.equal(
            (
                await templateService.updateTemplate(
                    mihomo.uuid,
                    undefined,
                    undefined,
                    Buffer.from(DEFAULT_TEMPLATE_MIHOMO, 'utf8').toString('base64'),
                )
            ).isOk,
            true,
        );
        assert.equal(
            (
                await templateService.updateTemplate(
                    clash.uuid,
                    undefined,
                    undefined,
                    Buffer.from(DEFAULT_TEMPLATE_CLASH, 'utf8').toString('base64'),
                )
            ).isOk,
            true,
        );
        assert.equal(
            (
                await templateService.updateTemplate(
                    stash.uuid,
                    undefined,
                    undefined,
                    Buffer.from(DEFAULT_TEMPLATE_STASH, 'utf8').toString('base64'),
                )
            ).isOk,
            true,
        );

        // Existing API list, reorder, tags, and schema backward compatibility without remote fields
        const allRes = await templateService.getAllTemplates();
        assert.equal(allRes.isOk, true);
        if (allRes.isOk) {
            assert.equal(allRes.response.total, 6);
        }
        const reorderRes = await templateService.reorderSubscriptionTemplates({
            items: [
                { uuid: defXray.uuid, viewPosition: 10 },
                { uuid: squadXray.uuid, viewPosition: 1 },
            ],
        });
        assert.equal(reorderRes.isOk, true);
        const setTagsRes = await templateService.setTags(squadXray.uuid, ['MOBILE', 'RU']);
        assert.equal(setTagsRes.isOk, true);
        const getTagsRes = await templateService.getTags();
        assert.equal(getTagsRes.isOk, true);
        if (getTagsRes.isOk) {
            assert.deepEqual(getTagsRes.response, ['MOBILE', 'RU']);
        }
        assert.equal(
            SubscriptionTemplateSchema.safeParse({
                uuid: defXray.uuid,
                viewPosition: 1,
                name: 'Default',
                tags: [],
                templateType: 'XRAY_JSON',
                templateJson: DEFAULT_TEMPLATE_XRAY_JSON,
                encodedTemplateYaml: null,
            }).success,
            true,
        );

        // Template rename invalidates both old & new template cache keys AND external squad cache key
        cache.deletedKeys = [];
        const renamed = await templateService.updateTemplate(
            squadXray.uuid,
            'SquadMobileV2',
            undefined,
            undefined,
        );
        assert.equal(renamed.isOk, true);
        assert.ok(
            cache.deletedKeys.includes(
                CACHE_KEYS.SUBSCRIPTION_TEMPLATE('SquadMobile', 'XRAY_JSON'),
            ),
        );
        assert.ok(
            cache.deletedKeys.includes(
                CACHE_KEYS.SUBSCRIPTION_TEMPLATE('SquadMobileV2', 'XRAY_JSON'),
            ),
        );
        assert.ok(
            cache.deletedKeys.includes(
                CACHE_KEYS.EXTERNAL_SQUAD_TEMPLATE_NAME('squad-1', 'XRAY_JSON'),
            ),
        );

        // Named template (External Squad) & Host-specific override generation
        const squadOut = JSON.parse(
            await generator.generateConfig({
                hosts: [createSampleHost()],
                isExtendedClient: false,
                mapperContext: {},
                overrideTemplateName: 'SquadMobileV2',
            }),
        ) as Array<{ outbounds: Array<{ tag: string }> }>;
        assert.equal(squadOut[0].outbounds[0].tag, 'proxy');
        assert.equal(squadOut[0].outbounds[1].tag, 'direct');

        const hostOverrideTemplate = {
            outbounds: [{ tag: 'host-direct', protocol: 'freedom' }],
            routing: { rules: [{ type: 'field', outboundTag: 'proxy' }] },
        };
        const hostOut = JSON.parse(
            await generator.generateConfig({
                hosts: [
                    createSampleHost({
                        clientOverrides: {
                            shuffleHost: false,
                            mihomoX25519: false,
                            mihomoIpVersion: null,
                            serverDescription: null,
                            xrayJsonTemplate: hostOverrideTemplate,
                            mapper: {},
                        },
                    }),
                ],
                isExtendedClient: false,
                mapperContext: {},
            }),
        ) as Array<{ outbounds: Array<{ tag: string }> }>;
        assert.equal(hostOut[0].outbounds[1].tag, 'host-direct');

        // Remnawave Injector advanced template
        const injectorTemplate = {
            outbounds: [{ tag: 'direct', protocol: 'freedom' }],
            remnawave: {
                addVirtualHostAsOutbound: true,
                injectHosts: [
                    {
                        selector: { type: 'tagRegex', pattern: '^EXIT$' },
                        selectFrom: 'HIDDEN',
                        tagPrefix: 'exit',
                    },
                ],
            },
        };
        await templateService.updateTemplate(defXray.uuid, undefined, injectorTemplate, undefined);
        const hiddenExit = createSampleHost({
            finalRemark: 'Exit-1',
            metadata: {
                ...createSampleHost().metadata,
                uuid: '33333333-3333-4333-8333-333333333333',
                isHidden: true,
                tags: ['EXIT'],
            },
        });
        const injectorOut = JSON.parse(
            await generator.generateConfig({
                hosts: [createSampleHost(), hiddenExit],
                isExtendedClient: false,
                mapperContext: {},
            }),
        ) as Array<{ outbounds: Array<{ tag: string }> }>;
        assert.deepEqual(
            injectorOut[0].outbounds.map((o) => o.tag),
            ['proxy', 'exit', 'direct'],
        );
    });
});
