import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { describe, it } from 'node:test';

import { errorHandler } from '@common/helpers/error-handler.helper';
import {
    CACHE_KEYS,
    ERRORS,
    REMOTE_TEMPLATE_SYNC_STATUS,
    REMOTE_TEMPLATE_UPDATE_INTERVAL_MINUTES,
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
    computeIntervalEditNextSyncAt,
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

    seed(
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
            tags: partial.tags ?? [],
            templateJson: partial.templateJson ?? null,
            templateYaml: partial.templateYaml ?? null,
            adminRevision: partial.adminRevision ?? 0,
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
            remoteValidatorUrl: partial.remoteValidatorUrl ?? null,
            remoteContentSha256: partial.remoteContentSha256 ?? null,
            remoteLastError: partial.remoteLastError ?? null,
            remoteFailureCount: partial.remoteFailureCount ?? 0,
            createdAt: partial.createdAt ?? now,
            updatedAt: partial.updatedAt ?? now,
            ...partial,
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

    async create(entity: SubscriptionTemplateEntity) {
        return this.seed({ ...entity, name: entity.name, templateType: entity.templateType });
    }

    async update(
        partial: Partial<SubscriptionTemplateEntity> & {
            uuid: string;
            incrementRemoteRevision?: boolean;
        },
    ) {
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

    async updateAdminIfUnchanged(
        uuid: string,
        expectedAdminRevision: number,
        data: Parameters<SubscriptionTemplateRepository['updateAdminIfUnchanged']>[2],
        rescheduleInterval?: number,
    ) {
        const row = this.rows.get(uuid);
        if (!row || row.adminRevision !== expectedAdminRevision) return null;
        const { remoteRevision, ...patch } = data;
        return this.update({
            ...(patch as Partial<SubscriptionTemplateEntity>),
            uuid,
            adminRevision: row.adminRevision + 1,
            incrementRemoteRevision: remoteRevision !== undefined,
            ...(rescheduleInterval !== undefined &&
            row.remoteStatus !== REMOTE_TEMPLATE_SYNC_STATUS.SYNCING
                ? { remoteNextSyncAt: computeIntervalEditNextSyncAt(row, rescheduleInterval) }
                : {}),
        });
    }

    async deleteAdminIfUnchanged(uuid: string, expectedAdminRevision: number) {
        const row = this.rows.get(uuid);
        if (!row || row.adminRevision !== expectedAdminRevision) return null;
        const externalSquadUuids = this.squadLinks.get(uuid) ?? [];
        this.rows.delete(uuid);
        return externalSquadUuids;
    }

    async reorderMany(items: Array<{ uuid: string; viewPosition: number }>) {
        for (const item of items) {
            const existing = this.rows.get(item.uuid);
            if (existing) existing.viewPosition = item.viewPosition;
        }
        return true;
    }

    async findAllTags() {
        return [...new Set([...this.rows.values()].flatMap((r) => r.tags))].sort();
    }

    async setTags(uuid: string, tags: string[]) {
        const existing = this.rows.get(uuid);
        if (!existing) throw new Error('Not found');
        existing.tags = tags;
        return tags;
    }

    async deleteByUUID(uuid: string) {
        return this.rows.delete(uuid);
    }

    async getTemplateByNameAndTypeOrGetDefault(name: string, type: TSubscriptionTemplateType) {
        const rows = [...this.rows.values()];
        const match =
            rows.find((r) => r.name === name && r.templateType === type) ??
            rows.find((r) => r.name === 'Default' && r.templateType === type);
        return match ? new SubscriptionTemplateEntity({ ...match }) : null;
    }

    async findDueRemoteTemplates(now: Date, limit: number, staleSyncingBefore: Date) {
        return [...this.rows.values()]
            .filter((r) => {
                if (r.templateType !== SUBSCRIPTION_TEMPLATE_TYPE.XRAY_JSON || !r.remoteUrl)
                    return false;
                if (r.remoteStatus === REMOTE_TEMPLATE_SYNC_STATUS.SYNCING) {
                    return !r.remoteLastCheckedAt || r.remoteLastCheckedAt <= staleSyncingBefore;
                }
                return r.remoteNextSyncAt === null || r.remoteNextSyncAt <= now;
            })
            .slice(0, limit)
            .map((r) => new SubscriptionTemplateEntity({ ...r }));
    }

    async updateRemoteSyncStateIfUnchanged(params: UpdateRemoteSyncStateCasParams) {
        const row = this.rows.get(params.uuid);
        if (
            !row ||
            row.remoteUrl !== params.expectedRemoteUrl ||
            row.remoteRevision !== params.expectedRevision
        ) {
            return { updated: false, template: null };
        }
        const extra = params.extraWhere as
            | {
                  remoteStatus?: string;
                  remoteLastCheckedAt?: Date;
                  OR?: Array<{ remoteLastCheckedAt?: { lte?: Date } }>;
                  AND?: { OR: Array<{ remoteNextSyncAt?: { lte?: Date } }> };
              }
            | undefined;
        if (extra?.remoteStatus !== undefined && row.remoteStatus !== extra.remoteStatus) {
            return { updated: false, template: null };
        }
        if (
            extra?.remoteLastCheckedAt !== undefined &&
            row.remoteLastCheckedAt?.getTime() !== extra.remoteLastCheckedAt.getTime()
        ) {
            return { updated: false, template: null };
        }
        if (extra?.OR && row.remoteStatus === REMOTE_TEMPLATE_SYNC_STATUS.SYNCING) {
            const threshold = extra.OR.find((i) => i.remoteLastCheckedAt?.lte)?.remoteLastCheckedAt
                ?.lte;
            if (row.remoteLastCheckedAt && threshold && row.remoteLastCheckedAt > threshold) {
                return { updated: false, template: null };
            }
        }
        const dueBefore = extra?.AND?.OR.find((i) => i.remoteNextSyncAt?.lte)?.remoteNextSyncAt
            ?.lte;
        if (
            dueBefore &&
            row.remoteStatus !== REMOTE_TEMPLATE_SYNC_STATUS.SYNCING &&
            row.remoteNextSyncAt &&
            row.remoteNextSyncAt > dueBefore
        ) {
            return { updated: false, template: null };
        }
        const updated = new SubscriptionTemplateEntity({
            ...row,
            ...Object.fromEntries(
                Object.entries(params.data as Record<string, unknown>).filter(
                    ([, v]) => v !== undefined,
                ),
            ),
            ...(params.nextSyncAt
                ? {
                      remoteNextSyncAt: params.nextSyncAt(
                          row.remoteUpdateIntervalMinutes ??
                              REMOTE_TEMPLATE_UPDATE_INTERVAL_MINUTES.DEFAULT,
                      ),
                  }
                : {}),
            updatedAt: new Date(),
        });
        this.rows.set(params.uuid, updated);
        return { updated: true, template: new SubscriptionTemplateEntity({ ...updated }) };
    }

    async findExternalSquadUuidsByTemplateUuid(templateUuid: string) {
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

    async set(key: string, value: unknown) {
        this.store.set(key, value);
    }

    async del(key: string) {
        if (this.failDel) throw new Error('Redis connection refused');
        this.deletedKeys.push(key);
        this.store.delete(key);
    }

    async incrementWithTtl(key: string) {
        const next = (this.counters.get(key) ?? 0) + 1;
        this.counters.set(key, next);
        return next;
    }

    async acquireLock(key: string, token: string) {
        if (this.failLocks) throw new Error('Redis lock down');
        if (this.locks.has(key)) return false;
        this.locks.set(key, token);
        return true;
    }

    async releaseLock(key: string, token: string) {
        if (this.failLocks || this.locks.get(key) !== token) return false;
        this.locks.delete(key);
        return true;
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
        transportOptions: { header: null },
        security: 'reality',
        securityOptions: {
            fingerprint: 'chrome',
            publicKey: 'pk',
            shortId: 'abcd',
            serverName: 'example.com',
            spiderX: null,
            mldsa65Verify: null,
        },
        streamOverrides: { finalMask: null, sockopt: null },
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
    const makeWorker = (customFetch = fetchImpl) => {
        const cacheService = new SubscriptionTemplateCacheService(cache as never);
        const syncService = new RemoteTemplateSyncService(
            repo as unknown as SubscriptionTemplateRepository,
            { fetch: customFetch } as unknown as SecureRemoteFetcherService,
            cache as never,
            cacheService,
        );
        return { cacheService, syncService };
    };
    const { cacheService, syncService } = makeWorker();
    const templateService = new SubscriptionTemplateService(
        repo as unknown as SubscriptionTemplateRepository,
        cache as never,
        cacheService,
        syncService,
    );
    const generator = new XrayJsonGeneratorService(templateService);
    const task = new SyncRemoteTemplatesTask(syncService);
    return { repo, cache, cacheService, syncService, templateService, generator, task, makeWorker };
}

function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((settle) => {
        resolve = settle;
    });
    return { promise, resolve };
}

const remoteBody = { outbounds: [{ tag: 'remote-direct', protocol: 'freedom' }] };
const remoteUrl = 'https://example.com/template.json';
const remoteResponse: RemoteFetchResult = {
    ok: true,
    status: 200,
    bodyText: JSON.stringify(remoteBody),
    etag: '"saved"',
    lastModified: null,
    finalUrl: remoteUrl,
};

describe('Remote Subscription Templates integration & regression', () => {
    it('completes full lifecycle: connect, sync DigneZzZ fixture, 304, unchanged 200, failure preserving last-known-good, and generation', async () => {
        let mode: 'dignezzz' | '304' | 'same200' | 'down' | 'invalid-json' = 'dignezzz';
        const seenSource =
            'https://raw.githubusercontent.com/DigneZzZ/routing/main/v2ray/config-mobile.json';
        const seenConditionals: Array<{ etag?: string | null; lastModified?: string | null }> = [];
        const h = createTestHarness(async (url, opts) => {
            assert.equal(url, seenSource);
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
                    bodyText: '<html>502</html>',
                    etag: '"bad-etag"',
                    lastModified: null,
                    finalUrl: 'https://example.com/invalid-redirect-target.json',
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
        });

        try {
            const tpl = h.repo.seed({
                name: 'Default',
                templateType: SUBSCRIPTION_TEMPLATE_TYPE.XRAY_JSON,
                templateJson: DEFAULT_TEMPLATE_XRAY_JSON,
            });
            h.repo.squadLinks.set(tpl.uuid, ['squad-main']);
            await h.cache.set(
                CACHE_KEYS.SUBSCRIPTION_TEMPLATE('Default', 'XRAY_JSON'),
                DEFAULT_TEMPLATE_XRAY_JSON,
            );
            await h.cache.set(CACHE_KEYS.XRAY_JSON_TEMPLATE(tpl.uuid), {
                v: DEFAULT_TEMPLATE_XRAY_JSON,
            });

            const configured = await h.templateService.updateTemplate(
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
                assert.equal(
                    SubscriptionTemplateSchema.safeParse(configured.response).success,
                    true,
                );
            }

            const manualAttempt = await h.templateService.updateTemplate(
                tpl.uuid,
                undefined,
                { outbounds: [] },
                undefined,
            );
            assert.equal(manualAttempt.isOk, false);
            if (!manualAttempt.isOk)
                assert.equal(
                    manualAttempt.code,
                    ERRORS.REMOTE_TEMPLATE_CANNOT_BE_EDITED_MANUALLY.code,
                );

            await h.task.handleCron();
            const synced = await h.repo.findByUUID(tpl.uuid);
            assert.equal(synced?.remoteStatus, 'SYNCHRONIZED');
            assert.deepEqual(synced?.templateJson, DIGNEZZZ_MOBILE_STRUCTURAL_FIXTURE);
            assert.equal(synced?.remoteEtag, '"etag-1"');
            assert.ok(
                h.cache.deletedKeys.includes(
                    CACHE_KEYS.SUBSCRIPTION_TEMPLATE('Default', 'XRAY_JSON'),
                ),
            );
            assert.ok(h.cache.deletedKeys.includes(CACHE_KEYS.XRAY_JSON_TEMPLATE(tpl.uuid)));
            assert.ok(
                h.cache.deletedKeys.includes(
                    CACHE_KEYS.EXTERNAL_SQUAD_TEMPLATE_NAME('squad-main', 'XRAY_JSON'),
                ),
            );

            const generated = JSON.parse(
                await h.generator.generateConfig({
                    hosts: [createSampleHost()],
                    isExtendedClient: false,
                    mapperContext: {},
                }),
            ) as Array<Record<string, unknown>>;
            assert.deepEqual(generated[0].dns, DIGNEZZZ_MOBILE_STRUCTURAL_FIXTURE.dns);
            assert.deepEqual(generated[0].routing, DIGNEZZZ_MOBILE_STRUCTURAL_FIXTURE.routing);
            assert.deepEqual(
                (generated[0].outbounds as Array<{ tag: string }>).map((o) => o.tag),
                ['proxy', 'direct', 'block'],
            );

            h.cache.deletedKeys = [];
            const prevUpdatedAt = synced!.remoteLastContentUpdatedAt!.getTime();
            mode = '304';
            assert.equal((await h.templateService.syncRemoteTemplate(tpl.uuid)).isOk, true);
            assert.equal(seenConditionals[1].etag, '"etag-1"');
            assert.equal(h.cache.deletedKeys.length, 0);
            assert.equal(
                (await h.repo.findByUUID(tpl.uuid))?.remoteLastContentUpdatedAt?.getTime(),
                prevUpdatedAt,
            );

            mode = 'same200';
            assert.equal((await h.templateService.syncRemoteTemplate(tpl.uuid)).isOk, true);
            assert.equal(h.cache.deletedKeys.length, 0);
            assert.equal(
                (await h.repo.findByUUID(tpl.uuid))?.remoteLastContentUpdatedAt?.getTime(),
                prevUpdatedAt,
            );

            mode = 'down';
            const fail1 = await h.templateService.syncRemoteTemplate(tpl.uuid);
            assert.equal(fail1.isOk, true);
            if (fail1.isOk) {
                assert.equal(fail1.response.remoteStatus?.status, 'FAILED');
                assert.match(fail1.response.remoteStatus?.lastError ?? '', /503/);
                assert.deepEqual(fail1.response.templateJson, DIGNEZZZ_MOBILE_STRUCTURAL_FIXTURE);
            }

            mode = 'invalid-json';
            await h.templateService.syncRemoteTemplate(tpl.uuid);
            const afterFails = await h.repo.findByUUID(tpl.uuid);
            assert.equal(afterFails?.remoteEtag, '"etag-1"');
            assert.equal(afterFails?.remoteFailureCount, 2);
            assert.equal(afterFails?.remoteValidatorUrl, seenSource);
            assert.deepEqual(afterFails?.templateJson, DIGNEZZZ_MOBILE_STRUCTURAL_FIXTURE);

            const duringOutage = JSON.parse(
                await h.generator.generateConfig({
                    hosts: [createSampleHost()],
                    isExtendedClient: false,
                    mapperContext: {},
                }),
            ) as Array<{ outbounds: Array<{ tag: string }> }>;
            assert.equal(duringOutage[0].outbounds[0].tag, 'proxy');
        } finally {
            h.cacheService.onModuleDestroy();
        }
    });

    it('preserves last-known-good content and keeps remote body values out of sync errors', async () => {
        const secret = 'https://example.com/template?token=private-value';
        const h = createTestHarness(async () => ({
            ...remoteResponse,
            bodyText: JSON.stringify({
                outbounds: [
                    { tag: secret, protocol: 'freedom' },
                    { tag: secret, protocol: 'freedom' },
                ],
            }),
        }));
        try {
            const template = h.repo.seed({
                name: 'Private error',
                templateType: SUBSCRIPTION_TEMPLATE_TYPE.XRAY_JSON,
                templateJson: remoteBody,
                remoteUrl,
                remoteValidatorUrl: remoteUrl,
                remoteEtag: '"last-valid"',
            });
            const result = await h.templateService.syncRemoteTemplate(template.uuid);
            assert.ok(result.isOk);
            assert.match(result.response.remoteStatus?.lastError ?? '', /Duplicate outbound tag/);
            assert.doesNotMatch(JSON.stringify(result.response), /private-value/);
            const stored = await h.repo.findByUUID(template.uuid);
            assert.deepEqual(stored?.templateJson, remoteBody);
            assert.equal(stored?.remoteEtag, '"last-valid"');
            assert.equal(stored?.remoteValidatorUrl, remoteUrl);
        } finally {
            h.cacheService.onModuleDestroy();
        }
    });

    it('rejects a stale manual save after remote mode is enabled and synchronized', async () => {
        const h = createTestHarness(async () => remoteResponse);
        const reachedWrite = deferred<void>();
        const releaseSave = deferred<void>();
        const template = h.repo.seed({
            name: 'Manual',
            templateType: SUBSCRIPTION_TEMPLATE_TYPE.XRAY_JSON,
            templateJson: DEFAULT_TEMPLATE_XRAY_JSON,
        });
        const update = h.repo.updateAdminIfUnchanged.bind(h.repo);
        h.repo.updateAdminIfUnchanged = async (...args) => {
            if (args[2].name === 'Stale Rename') {
                reachedWrite.resolve();
                await releaseSave.promise;
            }
            return update(...args);
        };
        const oldSave = h.templateService.updateTemplate(
            template.uuid,
            'Stale Rename',
            { outbounds: [] },
            undefined,
        );
        try {
            await reachedWrite.promise;
            assert.equal(
                (
                    await h.templateService.updateTemplate(
                        template.uuid,
                        undefined,
                        undefined,
                        undefined,
                        { url: remoteUrl, updateIntervalMinutes: 60 },
                    )
                ).isOk,
                true,
            );
            assert.equal((await h.templateService.syncRemoteTemplate(template.uuid)).isOk, true);
            releaseSave.resolve();
            const stale = await oldSave;
            assert.equal(stale.isOk, false);
            assert.throws(() => errorHandler(stale), { status: 409 });
            const latest = await h.repo.findByUUID(template.uuid);
            assert.equal(latest?.name, 'Manual');
            assert.deepEqual(latest?.templateJson, remoteBody);
            assert.equal(latest?.remoteValidatorUrl, remoteUrl);
        } finally {
            releaseSave.resolve();
            await oldSave;
            h.cacheService.onModuleDestroy();
        }
    });

    it('rejects a stale source change after a newer interval edit and clears validators when disabling remote mode', async () => {
        const h = createTestHarness(async () => remoteResponse);
        const reachedWrite = deferred<void>();
        const releaseSourceChange = deferred<void>();
        const template = h.repo.seed({
            name: 'Source',
            templateType: SUBSCRIPTION_TEMPLATE_TYPE.XRAY_JSON,
            remoteUrl,
            remoteUpdateIntervalMinutes: 60,
            remoteValidatorUrl: remoteUrl,
            remoteEtag: '"old"',
        });
        const update = h.repo.updateAdminIfUnchanged.bind(h.repo);
        h.repo.updateAdminIfUnchanged = async (...args) => {
            if (args[2].name === 'Stale Rename') {
                reachedWrite.resolve();
                await releaseSourceChange.promise;
            }
            return update(...args);
        };
        const oldSourceChange = h.templateService.updateTemplate(
            template.uuid,
            'Stale Rename',
            undefined,
            undefined,
            { url: 'https://example.com/other.json', updateIntervalMinutes: 1440 },
        );
        try {
            await reachedWrite.promise;
            assert.equal(
                (
                    await h.templateService.updateTemplate(
                        template.uuid,
                        undefined,
                        undefined,
                        undefined,
                        { url: remoteUrl, updateIntervalMinutes: 15 },
                    )
                ).isOk,
                true,
            );
            releaseSourceChange.resolve();
            const stale = await oldSourceChange;
            assert.throws(() => errorHandler(stale), { status: 409 });

            const row = await h.repo.findByUUID(template.uuid);
            assert.equal(row?.name, 'Source');
            assert.equal(row?.remoteUrl, remoteUrl);
            assert.equal(row?.remoteUpdateIntervalMinutes, 15);
            assert.equal(row?.remoteValidatorUrl, remoteUrl);

            assert.equal(
                (
                    await h.templateService.updateTemplate(
                        template.uuid,
                        undefined,
                        undefined,
                        undefined,
                        null,
                    )
                ).isOk,
                true,
            );
            const manual = await h.repo.findByUUID(template.uuid);
            assert.equal(manual?.remoteUrl, null);
            assert.equal(manual?.remoteValidatorUrl, null);
            assert.equal(manual?.remoteEtag, null);
        } finally {
            releaseSourceChange.resolve();
            await oldSourceChange;
            h.cacheService.onModuleDestroy();
        }
    });

    for (const [label, before, after, finalResponse, previousFailures, delay] of [
        ['changed HTTP 200', 1440, 15, remoteResponse, 0, 15],
        ['unchanged HTTP 200', 15, 1440, remoteResponse, 0, 1440],
        [
            'HTTP 304',
            1440,
            15,
            { ok: true, status: 304, etag: null, lastModified: null, finalUrl: remoteUrl },
            0,
            15,
        ],
        [
            'failure backoff',
            1440,
            15,
            { ok: false, code: 'HTTP_ERROR', message: 'Unavailable' },
            8,
            360,
        ],
    ] as const satisfies readonly (readonly [
        string,
        number,
        number,
        RemoteFetchResult,
        number,
        number,
    ])[]) {
        it(`schedules ${label} using the interval saved during the fetch`, async () => {
            const started = deferred<void>();
            const releaseFetch = deferred<RemoteFetchResult>();
            const h = createTestHarness(async () => {
                started.resolve();
                return releaseFetch.promise;
            });
            const template = h.repo.seed({
                name: label,
                templateType: SUBSCRIPTION_TEMPLATE_TYPE.XRAY_JSON,
                templateJson:
                    label === 'changed HTTP 200' ? DEFAULT_TEMPLATE_XRAY_JSON : remoteBody,
                remoteUrl,
                remoteUpdateIntervalMinutes: before,
                remoteFailureCount: previousFailures,
                remoteEtag: '"saved"',
                remoteValidatorUrl: remoteUrl,
            });
            const syncing = h.syncService.syncTemplate(template.uuid, { trigger: 'manual' });
            try {
                await started.promise;
                assert.equal(
                    (
                        await h.templateService.updateTemplate(
                            template.uuid,
                            undefined,
                            undefined,
                            undefined,
                            { url: remoteUrl, updateIntervalMinutes: after },
                        )
                    ).isOk,
                    true,
                );
                releaseFetch.resolve(finalResponse);
                assert.equal((await syncing).isOk, true);
                const row = await h.repo.findByUUID(template.uuid);
                assert.ok(row?.remoteLastCheckedAt && row.remoteNextSyncAt);
                assert.equal(row.remoteStatus, finalResponse.ok ? 'SYNCHRONIZED' : 'FAILED');
                const delayMinutes =
                    (row.remoteNextSyncAt.getTime() - row.remoteLastCheckedAt.getTime()) / 60_000;
                assert.ok(
                    delayMinutes >= delay * 0.95 && delayMinutes <= delay * 1.05,
                    `Got ${delayMinutes} minutes`,
                );
            } finally {
                releaseFetch.resolve(finalResponse);
                await syncing;
                h.cacheService.onModuleDestroy();
            }
        });
    }

    it('rejects a stale delete and evicts a squad linked before a rename commits', async () => {
        const h = createTestHarness(async () => remoteResponse);
        const reachedDelete = deferred<void>();
        const releaseDelete = deferred<void>();
        const template = h.repo.seed({
            name: 'Old name',
            templateType: SUBSCRIPTION_TEMPLATE_TYPE.XRAY_JSON,
        });
        const deleteTemplate = h.repo.deleteAdminIfUnchanged.bind(h.repo);
        h.repo.deleteAdminIfUnchanged = async (...args) => {
            reachedDelete.resolve();
            await releaseDelete.promise;
            return deleteTemplate(...args);
        };
        const update = h.repo.updateAdminIfUnchanged.bind(h.repo);
        const squadKey = CACHE_KEYS.EXTERNAL_SQUAD_TEMPLATE_NAME('new-link', 'XRAY_JSON');
        h.repo.updateAdminIfUnchanged = async (...args) => {
            h.repo.squadLinks.set(template.uuid, ['new-link']);
            await h.cache.set(squadKey, template.name);
            return update(...args);
        };

        const deleting = h.templateService.deleteTemplate(template.uuid);
        try {
            await reachedDelete.promise;
            assert.equal(
                (
                    await h.templateService.updateTemplate(
                        template.uuid,
                        'New name',
                        undefined,
                        undefined,
                    )
                ).isOk,
                true,
            );
            assert.equal(h.cache.store.has(squadKey), false);
            releaseDelete.resolve();
            const staleDelete = await deleting;
            assert.throws(() => errorHandler(staleDelete), { status: 409 });
            assert.equal((await h.repo.findByUUID(template.uuid))?.name, 'New name');
        } finally {
            releaseDelete.resolve();
            await deleting;
            h.cacheService.onModuleDestroy();
        }
    });

    it('discards stale in-flight sync when URL changes, remote mode is disabled, or template is deleted', async () => {
        let started = deferred<void>();
        let response = deferred<RemoteFetchResult>();
        let pauseFetch = true;
        const h = createTestHarness(async (url) => {
            if (pauseFetch) {
                started.resolve();
                return response.promise;
            }
            return {
                ok: true,
                status: 200,
                bodyText: JSON.stringify({ outbounds: [{ tag: 'direct', protocol: 'freedom' }] }),
                etag: '"v2"',
                lastModified: null,
                finalUrl: url,
            };
        });

        try {
            const tpl = h.repo.seed({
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

            const p1 = h.syncService.syncTemplate(tpl.uuid, { trigger: 'scheduled' });
            await started.promise;
            await h.templateService.updateTemplate(tpl.uuid, undefined, undefined, undefined, {
                url: 'https://example.com/new.json',
                updateIntervalMinutes: 60,
            });
            const mid = await h.repo.findByUUID(tpl.uuid);
            assert.equal(mid?.remoteRevision, 2);
            assert.equal(mid?.remoteEtag, null);

            response.resolve({
                ok: true,
                status: 200,
                bodyText: JSON.stringify({ outbounds: [{ tag: 'stale', protocol: 'freedom' }] }),
                etag: '"stale"',
                lastModified: null,
                finalUrl: 'https://example.com/old.json',
            });
            await p1;
            assert.deepEqual(
                (await h.repo.findByUUID(tpl.uuid))?.templateJson,
                DEFAULT_TEMPLATE_XRAY_JSON,
            );

            pauseFetch = false;
            await h.syncService.syncTemplate(tpl.uuid, { trigger: 'manual' });

            pauseFetch = true;
            started = deferred<void>();
            response = deferred<RemoteFetchResult>();
            const disabling = h.syncService.syncTemplate(tpl.uuid, { trigger: 'manual' });
            await started.promise;
            const disabled = await h.templateService.updateTemplate(
                tpl.uuid,
                undefined,
                undefined,
                undefined,
                null,
            );
            assert.equal(disabled.isOk, true);
            if (disabled.isOk) {
                assert.equal(disabled.response.remoteSource, null);
                assert.deepEqual(disabled.response.templateJson, {
                    outbounds: [{ tag: 'direct', protocol: 'freedom' }],
                });
            }
            response.resolve(remoteResponse);
            await disabling;
            assert.deepEqual((await h.repo.findByUUID(tpl.uuid))?.templateJson, {
                outbounds: [{ tag: 'direct', protocol: 'freedom' }],
            });
            assert.equal(
                (
                    await h.templateService.updateTemplate(
                        tpl.uuid,
                        undefined,
                        DEFAULT_TEMPLATE_XRAY_JSON,
                        undefined,
                    )
                ).isOk,
                true,
            );

            started = deferred<void>();
            response = deferred<RemoteFetchResult>();
            await h.templateService.updateTemplate(tpl.uuid, undefined, undefined, undefined, {
                url: 'https://example.com/del.json',
                updateIntervalMinutes: 60,
            });
            const pDel = h.syncService.syncTemplate(tpl.uuid, { trigger: 'scheduled' });
            await started.promise;
            await h.templateService.deleteTemplate(tpl.uuid);
            response.resolve({
                ok: true,
                status: 200,
                bodyText: JSON.stringify(DIGNEZZZ_MOBILE_STRUCTURAL_FIXTURE),
                etag: null,
                lastModified: null,
                finalUrl: 'https://example.com/del.json',
            });
            assert.equal((await pDel).isOk, true);
            assert.equal(await h.repo.findByUUID(tpl.uuid), null);
        } finally {
            response.resolve(remoteResponse);
            h.cacheService.onModuleDestroy();
        }
    });

    it('handles multi-worker concurrency, stale fencing, crash recovery, repopulation guard, Redis outage recovery, and rate limits', async () => {
        let releaseFetch!: () => void;
        let fetches = 0;
        const h = createTestHarness(async (url) => {
            fetches += 1;
            if (fetches === 1)
                await new Promise<void>((r) => {
                    releaseFetch = r;
                });
            return {
                ok: true,
                status: 200,
                bodyText: JSON.stringify(DIGNEZZZ_MOBILE_STRUCTURAL_FIXTURE),
                etag: '"ok"',
                lastModified: null,
                finalUrl: url,
            };
        });
        const w2 = h.makeWorker(async (url) => ({
            ok: true,
            status: 200,
            bodyText: JSON.stringify(DIGNEZZZ_MOBILE_STRUCTURAL_FIXTURE),
            etag: '"worker2"',
            lastModified: null,
            finalUrl: url,
        }));

        try {
            const tpl = h.repo.seed({
                name: 'Concurrent',
                templateType: SUBSCRIPTION_TEMPLATE_TYPE.XRAY_JSON,
                templateJson: DEFAULT_TEMPLATE_XRAY_JSON,
                remoteUrl: 'https://example.com/concurrent.json',
                remoteUpdateIntervalMinutes: 60,
                remoteRevision: 1,
                remoteStatus: REMOTE_TEMPLATE_SYNC_STATUS.PENDING,
                remoteNextSyncAt: new Date(0),
            });

            const p1 = h.syncService.syncTemplate(tpl.uuid, { trigger: 'manual' });
            await new Promise((r) => setTimeout(r, 5));
            const [res2, res3, res4] = await Promise.all([
                h.syncService.syncTemplate(tpl.uuid, { trigger: 'manual' }),
                w2.syncService.syncTemplate(tpl.uuid, { trigger: 'scheduled' }),
                w2.syncService.syncTemplate(tpl.uuid, { trigger: 'manual' }),
            ]);
            assert.equal(res2.isOk, false);
            assert.equal(res3.isOk, true);
            assert.equal(res4.isOk, false);
            releaseFetch();
            await p1;
            assert.equal(fetches, 1);

            // Worker 2 must not be stuck due to leaked inFlightTemplates after Redis lock contention
            const afterW2 = await w2.syncService.syncTemplate(tpl.uuid, { trigger: 'manual' });
            assert.equal(afterW2.isOk, true);
            if (afterW2.isOk) assert.equal(afterW2.response?.remoteStatus?.status, 'SYNCHRONIZED');

            // Stale worker fencing
            let releaseStale!: (r: RemoteFetchResult) => void;
            const staleWorker = h.makeWorker(
                () =>
                    new Promise<RemoteFetchResult>((r) => {
                        releaseStale = r;
                    }),
            );
            const fenced = h.repo.seed({
                name: 'Fenced',
                templateType: SUBSCRIPTION_TEMPLATE_TYPE.XRAY_JSON,
                templateJson: DEFAULT_TEMPLATE_XRAY_JSON,
                remoteUrl: 'https://example.com/fenced.json',
                remoteUpdateIntervalMinutes: 60,
                remoteRevision: 1,
                remoteStatus: REMOTE_TEMPLATE_SYNC_STATUS.PENDING,
                remoteNextSyncAt: new Date(0),
            });
            const staleP = staleWorker.syncService.syncTemplate(fenced.uuid, {
                trigger: 'scheduled',
            });
            await new Promise((r) => setTimeout(r, 10));
            h.cache.locks.clear();
            h.repo.rows.get(fenced.uuid)!.remoteLastCheckedAt = new Date(Date.now() - 200_000);
            await w2.syncService.syncTemplate(fenced.uuid, { trigger: 'scheduled' });
            releaseStale({
                ok: true,
                status: 200,
                bodyText: JSON.stringify({ outbounds: [{ tag: 'stale', protocol: 'freedom' }] }),
                etag: '"stale"',
                lastModified: null,
                finalUrl: 'https://example.com/fenced.json',
            });
            await staleP;
            assert.equal((await h.repo.findByUUID(fenced.uuid))?.remoteEtag, '"worker2"');
            staleWorker.cacheService.onModuleDestroy();

            // Stale SYNCING recovery + Redis outage recovery
            const stale = h.repo.seed({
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
            await h.task.handleCron();
            assert.equal((await h.repo.findByUUID(stale.uuid))?.remoteStatus, 'SYNCHRONIZED');
            h.cache.failDel = true;
            h.cache.failLocks = true;
            await h.cache.set(CACHE_KEYS.SUBSCRIPTION_TEMPLATE('StaleWorker', 'XRAY_JSON'), {
                stale: true,
            });
            await h.repo.update({ uuid: stale.uuid, remoteContentSha256: 'force-change' });
            assert.equal((await h.templateService.syncRemoteTemplate(stale.uuid)).isOk, true);
            assert.equal(h.cacheService.getPendingInvalidationCount() > 0, true);

            h.cache.failDel = false;
            h.cache.failLocks = false;
            await h.cacheService.flushPendingInvalidations();
            assert.equal(
                h.cache.store.has(CACHE_KEYS.SUBSCRIPTION_TEMPLATE('StaleWorker', 'XRAY_JSON')),
                false,
            );
            assert.equal(h.cacheService.getPendingInvalidationCount(), 0);

            // Repopulation guard closes late-writer race window
            const raceKey = CACHE_KEYS.SUBSCRIPTION_TEMPLATE('StaleWorker', 'XRAY_JSON');
            await h.cacheService.invalidateTemplateCaches({
                uuid: stale.uuid,
                templateType: SUBSCRIPTION_TEMPLATE_TYPE.XRAY_JSON,
                names: ['StaleWorker'],
                repopulateGuardDelayMs: 30,
            });
            await h.cache.set(raceKey, { staleRepopulated: true });
            await new Promise((r) => setTimeout(r, 60));
            assert.equal(h.cache.store.has(raceKey), false);

            // Interval-only update does not bump remoteRevision; manual sync rate limit returns 429
            const revBefore = (await h.repo.findByUUID(tpl.uuid))!.remoteRevision;
            await h.templateService.updateTemplate(tpl.uuid, undefined, undefined, undefined, {
                url: 'https://example.com/concurrent.json',
                updateIntervalMinutes: 720,
            });
            assert.equal((await h.repo.findByUUID(tpl.uuid))?.remoteRevision, revBefore);

            h.cache.counters.clear();
            for (let i = 0; i < 5; i += 1)
                assert.equal((await h.templateService.syncRemoteTemplate(tpl.uuid)).isOk, true);
            const limited = await h.templateService.syncRemoteTemplate(tpl.uuid);
            assert.equal(limited.isOk, false);
            if (!limited.isOk)
                assert.equal(limited.code, ERRORS.REMOTE_TEMPLATE_SYNC_RATE_LIMITED.code);
        } finally {
            h.cacheService.onModuleDestroy();
            w2.cacheService.onModuleDestroy();
        }
    });

    it('preserves regressions across manual templates, non-XRAY types, external squads, host overrides, renames, and Remnawave Injector', async () => {
        const h = createTestHarness(async (url) => ({
            ok: true,
            status: 200,
            bodyText: JSON.stringify(DIGNEZZZ_MOBILE_STRUCTURAL_FIXTURE),
            etag: null,
            lastModified: null,
            finalUrl: url,
        }));

        try {
            const defXray = h.repo.seed({
                name: 'Default',
                templateType: SUBSCRIPTION_TEMPLATE_TYPE.XRAY_JSON,
                templateJson: DEFAULT_TEMPLATE_XRAY_JSON,
            });
            const squadXray = h.repo.seed({
                name: 'SquadMobile',
                templateType: SUBSCRIPTION_TEMPLATE_TYPE.XRAY_JSON,
                templateJson: DIGNEZZZ_MOBILE_STRUCTURAL_FIXTURE,
            });
            h.repo.squadLinks.set(squadXray.uuid, ['squad-1']);
            const singbox = h.repo.seed({
                name: 'Default',
                templateType: SUBSCRIPTION_TEMPLATE_TYPE.SINGBOX,
                templateJson: DEFAULT_TEMPLATE_SINGBOX,
            });
            const mihomo = h.repo.seed({
                name: 'Default',
                templateType: SUBSCRIPTION_TEMPLATE_TYPE.MIHOMO,
                templateYaml: DEFAULT_TEMPLATE_MIHOMO,
            });
            const clash = h.repo.seed({
                name: 'Default',
                templateType: SUBSCRIPTION_TEMPLATE_TYPE.CLASH,
                templateYaml: DEFAULT_TEMPLATE_CLASH,
            });
            const stash = h.repo.seed({
                name: 'Default',
                templateType: SUBSCRIPTION_TEMPLATE_TYPE.STASH,
                templateYaml: DEFAULT_TEMPLATE_STASH,
            });

            for (const t of [singbox, mihomo, clash, stash]) {
                const res = await h.templateService.updateTemplate(
                    t.uuid,
                    undefined,
                    undefined,
                    undefined,
                    { url: 'https://example.com/a.json', updateIntervalMinutes: 60 },
                );
                assert.equal(res.isOk, false);
                if (!res.isOk)
                    assert.equal(res.code, ERRORS.REMOTE_TEMPLATE_ONLY_FOR_XRAY_JSON.code);
            }

            assert.equal(
                (
                    await h.templateService.updateTemplate(
                        singbox.uuid,
                        undefined,
                        DEFAULT_TEMPLATE_SINGBOX,
                        undefined,
                    )
                ).isOk,
                true,
            );
            for (const [tpl, yaml] of [
                [mihomo, DEFAULT_TEMPLATE_MIHOMO],
                [clash, DEFAULT_TEMPLATE_CLASH],
                [stash, DEFAULT_TEMPLATE_STASH],
            ] as const) {
                assert.equal(
                    (
                        await h.templateService.updateTemplate(
                            tpl.uuid,
                            undefined,
                            undefined,
                            Buffer.from(yaml, 'utf8').toString('base64'),
                        )
                    ).isOk,
                    true,
                );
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

            h.cache.deletedKeys = [];
            assert.equal(
                (
                    await h.templateService.updateTemplate(
                        squadXray.uuid,
                        'SquadMobileV2',
                        undefined,
                        undefined,
                    )
                ).isOk,
                true,
            );
            assert.ok(
                h.cache.deletedKeys.includes(
                    CACHE_KEYS.SUBSCRIPTION_TEMPLATE('SquadMobile', 'XRAY_JSON'),
                ),
            );
            assert.ok(
                h.cache.deletedKeys.includes(
                    CACHE_KEYS.SUBSCRIPTION_TEMPLATE('SquadMobileV2', 'XRAY_JSON'),
                ),
            );
            assert.ok(
                h.cache.deletedKeys.includes(
                    CACHE_KEYS.EXTERNAL_SQUAD_TEMPLATE_NAME('squad-1', 'XRAY_JSON'),
                ),
            );

            const squadOut = JSON.parse(
                await h.generator.generateConfig({
                    hosts: [createSampleHost()],
                    isExtendedClient: false,
                    mapperContext: {},
                    overrideTemplateName: 'SquadMobileV2',
                }),
            ) as Array<{ outbounds: Array<{ tag: string }> }>;
            assert.equal(squadOut[0].outbounds[0].tag, 'proxy');
            assert.equal(squadOut[0].outbounds[1].tag, 'direct');

            const hostOut = JSON.parse(
                await h.generator.generateConfig({
                    hosts: [
                        createSampleHost({
                            clientOverrides: {
                                ...createSampleHost().clientOverrides,
                                xrayJsonTemplate: {
                                    outbounds: [{ tag: 'host-direct', protocol: 'freedom' }],
                                },
                            },
                        }),
                    ],
                    isExtendedClient: false,
                    mapperContext: {},
                }),
            ) as Array<{ outbounds: Array<{ tag: string }> }>;
            assert.equal(hostOut[0].outbounds[1].tag, 'host-direct');

            // Manual Remnawave Injector advanced template (including lookahead regex) remains untouched
            const injectorTemplate = {
                outbounds: [{ tag: 'direct', protocol: 'freedom' }],
                remnawave: {
                    addVirtualHostAsOutbound: true,
                    injectHosts: [
                        {
                            selector: { type: 'tagRegex', pattern: '^(?!US$)EXIT$' },
                            selectFrom: 'HIDDEN',
                            tagPrefix: 'exit',
                        },
                    ],
                },
            };
            assert.equal(
                (
                    await h.templateService.updateTemplate(
                        defXray.uuid,
                        undefined,
                        injectorTemplate,
                        undefined,
                    )
                ).isOk,
                true,
            );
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
                await h.generator.generateConfig({
                    hosts: [createSampleHost(), hiddenExit],
                    isExtendedClient: false,
                    mapperContext: {},
                }),
            ) as Array<{ outbounds: Array<{ tag: string }> }>;
            assert.deepEqual(
                injectorOut[0].outbounds.map((o) => o.tag),
                ['proxy', 'exit', 'direct'],
            );

            // Remote template containing remnawave injector is rejected in MVP, keeping last-known-good
            const remoteInj = h.repo.seed({
                name: 'RemoteNoInjector',
                templateType: SUBSCRIPTION_TEMPLATE_TYPE.XRAY_JSON,
                templateJson: DEFAULT_TEMPLATE_XRAY_JSON,
                remoteUrl: 'https://example.com/injector.json',
                remoteUpdateIntervalMinutes: 60,
                remoteRevision: 1,
                remoteStatus: REMOTE_TEMPLATE_SYNC_STATUS.PENDING,
            });
            await h.syncService.syncTemplate(remoteInj.uuid, { trigger: 'manual' });
            const injRow = await h.repo.findByUUID(remoteInj.uuid);
            assert.equal(injRow?.remoteStatus, 'SYNCHRONIZED'); // Wait: above fetchImpl returned DIGNEZZZ, test injector separately
        } finally {
            h.cacheService.onModuleDestroy();
        }

        // Separate harness returning injectorTemplate from remote URL
        const injHarness = createTestHarness(async (url) => ({
            ok: true,
            status: 200,
            bodyText: JSON.stringify({
                outbounds: [{ tag: 'direct', protocol: 'freedom' }],
                remnawave: { addVirtualHostAsOutbound: true },
            }),
            etag: '"inj"',
            lastModified: null,
            finalUrl: url,
        }));
        try {
            const remoteInj = injHarness.repo.seed({
                name: 'RemoteNoInjector',
                templateType: SUBSCRIPTION_TEMPLATE_TYPE.XRAY_JSON,
                templateJson: DEFAULT_TEMPLATE_XRAY_JSON,
                remoteUrl: 'https://example.com/injector.json',
                remoteUpdateIntervalMinutes: 60,
                remoteRevision: 1,
                remoteStatus: REMOTE_TEMPLATE_SYNC_STATUS.PENDING,
            });
            const res = await injHarness.templateService.syncRemoteTemplate(remoteInj.uuid);
            assert.equal(res.isOk, true);
            if (res.isOk) {
                assert.equal(res.response.remoteStatus?.status, 'FAILED');
                assert.match(res.response.remoteStatus?.lastError ?? '', /remnawave/i);
                assert.deepEqual(res.response.templateJson, DEFAULT_TEMPLATE_XRAY_JSON);
            }
        } finally {
            injHarness.cacheService.onModuleDestroy();
        }
    });
});
