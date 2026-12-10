import { TransactionHost } from '@nestjs-cls/transactional';
import { TransactionalAdapterPrisma } from '@nestjs-cls/transactional-adapter-prisma';
import { PrismaClient } from '@prisma/client';
import Redis from 'ioredis';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

import { MemoryCacheService } from '@common/raw-cache/memory-cache.service';
import { RawCacheService } from '@common/raw-cache/raw-cache.service';
import {
    CACHE_KEYS,
    INTERNAL_CACHE_KEYS,
    SUBSCRIPTION_TEMPLATE_TYPE,
} from '@libs/contracts/constants';

import { DEFAULT_TEMPLATE_XRAY_JSON } from '@modules/subscription-template/constants';
import { XrayJsonGeneratorService } from '@modules/subscription-template/generators/xray-json.generator.service';
import {
    RemoteTemplateSyncService,
    safeParseJsonObject,
    SecureRemoteFetcherService,
    validateXrayJsonTemplate,
} from '@modules/subscription-template/remote';
import { SubscriptionTemplateRepository } from '@modules/subscription-template/repositories/subscription-template.repository';
import { ResolvedProxyConfig } from '@modules/subscription-template/resolve-proxy/interfaces';
import { SubscriptionTemplateCacheService } from '@modules/subscription-template/subscription-template-cache.service';
import { SubscriptionTemplateConverter } from '@modules/subscription-template/subscription-template.converter';
import { SubscriptionTemplateService } from '@modules/subscription-template/subscription-template.service';

import { DIGNEZZZ_MOBILE_STRUCTURAL_FIXTURE } from '../fixtures/dignezzz-config-mobile.fixture';

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
const TEST_REDIS_HOST = process.env.TEST_REDIS_HOST;
const TEST_REDIS_PORT = process.env.TEST_REDIS_PORT ? Number(process.env.TEST_REDIS_PORT) : NaN;
const HAS_REAL_INFRA =
    Boolean(TEST_DATABASE_URL) && Boolean(TEST_REDIS_HOST) && Number.isFinite(TEST_REDIS_PORT);

const XRAY_BINARY_PATH = process.env.XRAY_BINARY_PATH;
const HAS_XRAY_BINARY = Boolean(XRAY_BINARY_PATH) && fs.existsSync(XRAY_BINARY_PATH!);

function makeRedisStack(host: string, port: number) {
    const redis = new Redis({ host, port, db: 0, keyPrefix: 'ioraw:' });
    const mem = new MemoryCacheService(redis);
    const raw = new RawCacheService(redis, mem);
    const cacheSvc = new SubscriptionTemplateCacheService(raw);
    return { redis, mem, raw, cacheSvc };
}

function makeRepository(prisma: PrismaClient) {
    const adapter = new TransactionalAdapterPrisma({ prismaInjectionToken: PrismaClient });
    const transactions = new TransactionHost<TransactionalAdapterPrisma>({
        ...adapter.optionsFactory(prisma),
        connectionName: 'remote-template-test',
        enableTransactionProxy: false,
        defaultTxOptions: {},
    });
    return new SubscriptionTemplateRepository(
        transactions,
        new SubscriptionTemplateConverter(),
        {} as never,
    );
}

function deferred<T>() {
    let resolve!: (value: T) => void;
    const promise = new Promise<T>((settle) => {
        resolve = settle;
    });
    return { promise, resolve };
}

function makeSampleHost(): ResolvedProxyConfig {
    return {
        finalRemark: 'FI-Helsinki-VLESS',
        address: 'fi.example.com',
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
            publicKey: '9yV8v2R7i4s5P9n3q7L2m4x1c6Z8w0E5r2T4y6U8i0k',
            shortId: 'abcd1234',
            serverName: 'www.microsoft.com',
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
            tags: ['FI'],
            excludeFromSubscriptionTypes: [],
            inboundTag: 'VLESS_REALITY',
            configProfileUuid: null,
            configProfileInboundUuid: null,
            isDisabled: false,
            isHidden: false,
            viewPosition: 1,
            remark: 'FI-Helsinki-VLESS',
            vlessRouteId: null,
            rawInbound: null,
        },
    };
}

describe('Opt-in real PostgreSQL + Redis + Xray verification', () => {
    it(
        'verifies multi-worker concurrency, stale fencing, URL-change CAS, restart recovery, and cross-process API/Scheduler cache invalidation against real PostgreSQL and Redis',
        { skip: !HAS_REAL_INFRA },
        async () => {
            process.env.DATABASE_URL = TEST_DATABASE_URL!;
            process.env.DIRECT_URL = TEST_DATABASE_URL!;

            const prisma = new PrismaClient();
            await prisma.$connect();

            const apiCache = makeRedisStack(TEST_REDIS_HOST!, TEST_REDIS_PORT);
            const schedCache = makeRedisStack(TEST_REDIS_HOST!, TEST_REDIS_PORT);
            await apiCache.mem.onModuleInit();
            await schedCache.mem.onModuleInit();

            const repo = makeRepository(prisma);

            const runTag = randomUUID().slice(0, 8);
            const createdTemplateUuids: string[] = [];
            const createdSquadUuids: string[] = [];

            const makeSync = (fetchFn: SecureRemoteFetcherService['fetch'], cache = schedCache) =>
                new RemoteTemplateSyncService(
                    repo,
                    { fetch: fetchFn } as unknown as SecureRemoteFetcherService,
                    cache.raw,
                    cache.cacheSvc,
                );

            const createRemoteRow = async (
                suffix: string,
                overrides: Record<string, unknown> = {},
            ) => {
                const uuid = randomUUID();
                createdTemplateUuids.push(uuid);
                return prisma.subscriptionTemplate.create({
                    data: {
                        uuid,
                        name: `real-infra-${runTag}-${suffix}`,
                        templateType: SUBSCRIPTION_TEMPLATE_TYPE.XRAY_JSON,
                        templateJson: DEFAULT_TEMPLATE_XRAY_JSON,
                        remoteUrl: `https://example.com/${suffix}.json`,
                        remoteUpdateIntervalMinutes: 60,
                        remoteRevision: 1,
                        remoteStatus: 'PENDING',
                        remoteNextSyncAt: new Date(0),
                        ...overrides,
                    },
                });
            };

            try {
                // 1. Concurrent multi-worker sync + clean unlock
                const fetch1Started = deferred<void>();
                const releaseFetch1 = deferred<void>();
                let fetches1 = 0;
                const worker1 = makeSync(async (url) => {
                    fetches1 += 1;
                    if (fetches1 === 1) {
                        fetch1Started.resolve();
                        await releaseFetch1.promise;
                    }
                    return {
                        ok: true,
                        status: 200,
                        bodyText: JSON.stringify(DIGNEZZZ_MOBILE_STRUCTURAL_FIXTURE),
                        etag: '"w1"',
                        lastModified: null,
                        finalUrl: url,
                    };
                });
                const worker2 = makeSync(
                    async (url) => ({
                        ok: true,
                        status: 200,
                        bodyText: JSON.stringify({
                            outbounds: [{ tag: 'direct', protocol: 'freedom' }],
                        }),
                        etag: '"w2"',
                        lastModified: null,
                        finalUrl: url,
                    }),
                    apiCache,
                );

                const concurrentRow = await createRemoteRow('concurrent');
                const p1 = worker1.syncTemplate(concurrentRow.uuid, { trigger: 'manual' });
                await fetch1Started.promise;
                const [r2, r3] = await Promise.all([
                    worker2.syncTemplate(concurrentRow.uuid, { trigger: 'manual' }),
                    worker2.syncTemplate(concurrentRow.uuid, { trigger: 'scheduled' }),
                ]);
                assert.equal(r2.isOk, false);
                assert.equal(r3.isOk, true);
                if (r3.isOk) assert.equal(r3.response, null);
                releaseFetch1.resolve();
                assert.equal((await p1).isOk, true);
                assert.equal(fetches1, 1);

                const afterW2 = await worker2.syncTemplate(concurrentRow.uuid, {
                    trigger: 'manual',
                });
                assert.equal(afterW2.isOk, true);
                if (afterW2.isOk) {
                    assert.equal(afterW2.response?.remoteStatus?.status, 'SYNCHRONIZED');
                }

                // 2. Stale-worker fencing via claimedAt
                const staleStarted = deferred<void>();
                const releaseStale =
                    deferred<Awaited<ReturnType<SecureRemoteFetcherService['fetch']>>>();
                const staleWorker = makeSync(() => {
                    staleStarted.resolve();
                    return releaseStale.promise;
                });
                const fencedRow = await createRemoteRow('fenced');
                const staleP = staleWorker.syncTemplate(fencedRow.uuid, { trigger: 'scheduled' });
                await staleStarted.promise;
                await schedCache.redis.del(
                    INTERNAL_CACHE_KEYS.REMOTE_TEMPLATE_SYNC_LOCK(fencedRow.uuid),
                );
                await prisma.subscriptionTemplate.update({
                    where: { uuid: fencedRow.uuid },
                    data: { remoteLastCheckedAt: new Date(Date.now() - 200_000) },
                });
                await worker2.syncTemplate(fencedRow.uuid, { trigger: 'scheduled' });
                releaseStale.resolve({
                    ok: true,
                    status: 200,
                    bodyText: JSON.stringify({
                        outbounds: [{ tag: 'stale-out', protocol: 'freedom' }],
                    }),
                    etag: '"stale"',
                    lastModified: null,
                    finalUrl: 'https://example.com/fenced.json',
                });
                await staleP;
                const fencedFinal = await prisma.subscriptionTemplate.findUnique({
                    where: { uuid: fencedRow.uuid },
                });
                assert.equal(fencedFinal?.remoteEtag, '"w2"');

                // 3. Mid-flight URL change atomic revision increment discards stale payload
                const urlStarted = deferred<void>();
                const releaseUrl1 =
                    deferred<Awaited<ReturnType<SecureRemoteFetcherService['fetch']>>>();
                const urlSync = makeSync(() => {
                    urlStarted.resolve();
                    return releaseUrl1.promise;
                }, apiCache);
                const apiTemplateSvc = new SubscriptionTemplateService(
                    repo,
                    apiCache.raw,
                    apiCache.cacheSvc,
                    urlSync,
                );
                const urlRow = await createRemoteRow('url-change', {
                    remoteEtag: '"old-etag"',
                    remoteValidatorUrl: 'https://example.com/url-change.json',
                });
                const pUrl = urlSync.syncTemplate(urlRow.uuid, { trigger: 'scheduled' });
                await urlStarted.promise;
                const updated = await apiTemplateSvc.updateTemplate(
                    urlRow.uuid,
                    undefined,
                    undefined,
                    undefined,
                    { url: 'https://example.com/v2.json', updateIntervalMinutes: 15 },
                );
                assert.equal(updated.isOk, true);
                releaseUrl1.resolve({
                    ok: true,
                    status: 200,
                    bodyText: JSON.stringify(DIGNEZZZ_MOBILE_STRUCTURAL_FIXTURE),
                    etag: '"v1"',
                    lastModified: null,
                    finalUrl: 'https://example.com/url-change.json',
                });
                await pUrl;
                const urlAfter = await prisma.subscriptionTemplate.findUnique({
                    where: { uuid: urlRow.uuid },
                });
                assert.equal(urlAfter?.remoteUrl, 'https://example.com/v2.json');
                assert.equal(urlAfter?.remoteRevision, 2);
                assert.equal(urlAfter?.remoteEtag, null);
                assert.equal(urlAfter?.remoteValidatorUrl, null);
                assert.equal(urlAfter?.remoteUpdateIntervalMinutes, 15);
                assert.equal(urlAfter?.remoteStatus, 'PENDING');

                // 4. Restart recovery & 5. Cross-process API vs Scheduler L1 + Redis pub/sub invalidation
                const recoverRow = await createRemoteRow('recover', {
                    remoteStatus: 'SYNCING',
                    remoteLastCheckedAt: new Date(Date.now() - 200_000),
                    remoteNextSyncAt: new Date(Date.now() + 600_000),
                });
                const squadUuid = randomUUID();
                createdSquadUuids.push(squadUuid);
                await prisma.externalSquads.create({
                    data: { uuid: squadUuid, name: `sq-${runTag}`.slice(0, 30) },
                });
                await prisma.externalSquadsTemplates.create({
                    data: {
                        externalSquadUuid: squadUuid,
                        templateUuid: recoverRow.uuid,
                        templateType: SUBSCRIPTION_TEMPLATE_TYPE.XRAY_JSON,
                    },
                });

                const tplKey = CACHE_KEYS.SUBSCRIPTION_TEMPLATE(recoverRow.name, 'XRAY_JSON');
                const xrayKey = CACHE_KEYS.XRAY_JSON_TEMPLATE(recoverRow.uuid);
                const squadKey = CACHE_KEYS.EXTERNAL_SQUAD_TEMPLATE_NAME(squadUuid, 'XRAY_JSON');

                // Double read warms both Redis and API L1 LRUCache
                await apiTemplateSvc.getCachedTemplateByType('XRAY_JSON', recoverRow.name);
                await apiTemplateSvc.getCachedTemplateByType('XRAY_JSON', recoverRow.name);
                assert.ok(apiCache.mem.get(tplKey));
                await apiCache.raw.set(xrayKey, { stale: true }, 60);
                await apiCache.raw.set(squadKey, recoverRow.name, 60);

                await worker1.syncTemplate(recoverRow.uuid, { trigger: 'scheduled' });
                const invalidationDeadline = Date.now() + 2000;
                while (apiCache.mem.get(tplKey) && Date.now() < invalidationDeadline) {
                    await delay(20);
                }

                const recovered = await prisma.subscriptionTemplate.findUnique({
                    where: { uuid: recoverRow.uuid },
                });
                assert.equal(recovered?.remoteStatus, 'SYNCHRONIZED');
                assert.equal(apiCache.mem.get(tplKey), undefined);
                assert.equal(await apiCache.raw.get(xrayKey), null);
                assert.equal(await apiCache.raw.get(squadKey), null);
                const fresh = (await apiTemplateSvc.getCachedTemplateByType(
                    'XRAY_JSON',
                    recoverRow.name,
                )) as Record<string, unknown>;
                assert.deepEqual(fresh.routing, DIGNEZZZ_MOBILE_STRUCTURAL_FIXTURE.routing);

                // 6. Delayed cache repopulation guard
                await prisma.subscriptionTemplate.update({
                    where: { uuid: recoverRow.uuid },
                    data: {
                        templateJson: {
                            marker: 'v2-db',
                            outbounds: [{ tag: 'direct', protocol: 'freedom' }],
                        },
                    },
                });
                await schedCache.cacheSvc.invalidateTemplateCaches({
                    uuid: recoverRow.uuid,
                    templateType: 'XRAY_JSON',
                    names: [recoverRow.name],
                    repopulateGuardDelayMs: 200,
                });
                await new Promise((r) => setTimeout(r, 50));
                await apiCache.raw.set(tplKey, { marker: 'stale-v1' }, 3600);
                apiCache.mem.set(tplKey, { marker: 'stale-v1' });
                await new Promise((r) => setTimeout(r, 250));
                assert.equal(await apiCache.redis.get(tplKey), null);
                assert.equal(apiCache.mem.get(tplKey), undefined);
                const postRace = (await apiTemplateSvc.getCachedTemplateByType(
                    'XRAY_JSON',
                    recoverRow.name,
                )) as Record<string, unknown>;
                assert.equal(postRace.marker, 'v2-db');
            } finally {
                apiCache.cacheSvc.onModuleDestroy();
                schedCache.cacheSvc.onModuleDestroy();
                await prisma.externalSquadsTemplates.deleteMany({
                    where: { externalSquadUuid: { in: createdSquadUuids } },
                });
                await prisma.externalSquads.deleteMany({
                    where: { uuid: { in: createdSquadUuids } },
                });
                await prisma.subscriptionTemplate.deleteMany({
                    where: { uuid: { in: createdTemplateUuids } },
                });
                for (const uuid of createdTemplateUuids) {
                    await apiCache.redis.del(
                        CACHE_KEYS.XRAY_JSON_TEMPLATE(uuid),
                        INTERNAL_CACHE_KEYS.REMOTE_TEMPLATE_SYNC_LOCK(uuid),
                        INTERNAL_CACHE_KEYS.REMOTE_TEMPLATE_MANUAL_SYNC_RATE_LIMIT(uuid),
                    );
                }
                for (const sqUuid of createdSquadUuids) {
                    await apiCache.redis.del(
                        CACHE_KEYS.EXTERNAL_SQUAD_TEMPLATE_NAME(sqUuid, 'XRAY_JSON'),
                    );
                }
                await apiCache.mem.onModuleDestroy();
                await schedCache.mem.onModuleDestroy();
                apiCache.redis.disconnect();
                schedCache.redis.disconnect();
                await prisma.$disconnect();
            }
        },
    );

    it(
        'atomically rejects stale API writes and commits the interval saved during a remote fetch in PostgreSQL',
        { skip: !HAS_REAL_INFRA, timeout: 10_000 },
        async () => {
            const prisma = new PrismaClient({ datasourceUrl: TEST_DATABASE_URL });
            const api = makeRedisStack(TEST_REDIS_HOST!, TEST_REDIS_PORT);
            await api.mem.onModuleInit();
            const repo = makeRepository(prisma);
            const uuid = randomUUID();
            const url = 'https://example.com/postgres-cas.json';
            const content = { outbounds: [{ tag: 'verified', protocol: 'freedom' }] };
            const releaseFetch = deferred<void>();
            const fetchStarted = deferred<void>();
            const sync = new RemoteTemplateSyncService(
                repo,
                {
                    async fetch() {
                        fetchStarted.resolve();
                        await releaseFetch.promise;
                        return {
                            ok: true,
                            status: 200,
                            bodyText: JSON.stringify(content),
                            etag: '"verified"',
                            lastModified: null,
                            finalUrl: url,
                        };
                    },
                } as unknown as SecureRemoteFetcherService,
                api.raw,
                api.cacheSvc,
            );

            const staleRepo = makeRepository(prisma);
            const saveStarted = deferred<void>();
            const releaseSave = deferred<void>();
            const updateStale = staleRepo.updateAdminIfUnchanged.bind(staleRepo);
            staleRepo.updateAdminIfUnchanged = async (...args) => {
                saveStarted.resolve();
                await releaseSave.promise;
                return updateStale(...args);
            };
            const updateCurrent = repo.updateAdminIfUnchanged.bind(repo);
            const staleApi = new SubscriptionTemplateService(
                staleRepo,
                api.raw,
                api.cacheSvc,
                sync,
            );
            const currentApi = new SubscriptionTemplateService(repo, api.raw, api.cacheSvc, sync);

            try {
                await prisma.subscriptionTemplate.create({
                    data: {
                        uuid,
                        name: `cas-${uuid}`,
                        templateType: 'XRAY_JSON',
                        templateJson: {},
                    },
                });
                const oldSave = staleApi.updateTemplate(
                    uuid,
                    'Stale Rename',
                    { outbounds: [] },
                    undefined,
                );
                await saveStarted.promise;
                assert.equal(
                    (
                        await currentApi.updateTemplate(uuid, undefined, undefined, undefined, {
                            url,
                            updateIntervalMinutes: 1440,
                        })
                    ).isOk,
                    true,
                );

                const syncing = sync.syncTemplate(uuid, { trigger: 'manual' });
                await fetchStarted.promise;
                assert.equal(
                    (
                        await currentApi.updateTemplate(uuid, undefined, undefined, undefined, {
                            url,
                            updateIntervalMinutes: 15,
                        })
                    ).isOk,
                    true,
                );
                releaseFetch.resolve();
                assert.equal((await syncing).isOk, true);
                releaseSave.resolve();
                const stale = await oldSave;
                assert.equal(stale.isOk, false);
                if (!stale.isOk) assert.equal(stale.code, 'A266');

                const row = await prisma.subscriptionTemplate.findUniqueOrThrow({
                    where: { uuid },
                });
                assert.equal(row.name, `cas-${uuid}`);
                assert.equal(row.remoteStatus, 'SYNCHRONIZED');
                assert.equal(row.remoteEtag, '"verified"');
                assert.equal(row.remoteValidatorUrl, url);
                assert.deepEqual(row.templateJson, content);
                assert.equal(row.remoteRevision, 1);
                assert.equal(row.adminRevision, 2);
                const minutes =
                    (row.remoteNextSyncAt!.getTime() - row.remoteLastCheckedAt!.getTime()) / 60_000;
                assert.ok(minutes >= 14.25 && minutes <= 15.75, `Got ${minutes} minutes`);

                const secondFetchStarted = deferred<void>();
                const releaseSecondFetch = deferred<void>();
                const failureSync = new RemoteTemplateSyncService(
                    repo,
                    {
                        async fetch() {
                            secondFetchStarted.resolve();
                            await releaseSecondFetch.promise;
                            return { ok: false, code: 'HTTP_ERROR', message: 'Unavailable' };
                        },
                    } as unknown as SecureRemoteFetcherService,
                    api.raw,
                    api.cacheSvc,
                );

                await prisma.subscriptionTemplate.update({
                    where: { uuid },
                    data: { remoteFailureCount: 8 },
                });
                const reachedIntervalWrite = deferred<void>();
                const releaseIntervalWrite = deferred<void>();
                repo.updateAdminIfUnchanged = async (...args) => {
                    reachedIntervalWrite.resolve();
                    await releaseIntervalWrite.promise;
                    return updateCurrent(...args);
                };
                const failing = failureSync.syncTemplate(uuid, { trigger: 'manual' });
                try {
                    await secondFetchStarted.promise;
                    const editing = currentApi.updateTemplate(
                        uuid,
                        undefined,
                        undefined,
                        undefined,
                        { url, updateIntervalMinutes: 1440 },
                    );
                    await reachedIntervalWrite.promise;
                    releaseSecondFetch.resolve();
                    assert.ok((await failing).isOk);
                    releaseIntervalWrite.resolve();
                    assert.ok((await editing).isOk);
                    const failed = await prisma.subscriptionTemplate.findUniqueOrThrow({
                        where: { uuid },
                    });
                    assert.equal(failed.remoteStatus, 'FAILED');
                    assert.equal(failed.remoteFailureCount, 9);
                    assert.equal(failed.remoteUpdateIntervalMinutes, 1440);
                    assert.equal(
                        failed.remoteNextSyncAt!.getTime() - failed.remoteLastCheckedAt!.getTime(),
                        1280 * 60_000,
                    );
                } finally {
                    releaseSecondFetch.resolve();
                    releaseIntervalWrite.resolve();
                    await failing;
                    repo.updateAdminIfUnchanged = updateCurrent;
                }

                const squad = await prisma.externalSquads.create({
                    data: { name: uuid.slice(0, 20) },
                });
                try {
                    await prisma.externalSquadsTemplates.create({
                        data: {
                            externalSquadUuid: squad.uuid,
                            templateUuid: uuid,
                            templateType: 'XRAY_JSON',
                        },
                    });
                    const key = CACHE_KEYS.EXTERNAL_SQUAD_TEMPLATE_NAME(squad.uuid, 'XRAY_JSON');
                    await api.raw.set(key, row.name, 60);
                    assert.ok((await currentApi.deleteTemplate(uuid)).isOk);
                    assert.equal(await api.raw.get(key), null);
                    assert.equal(
                        await prisma.externalSquadsTemplates.count({
                            where: { templateUuid: uuid },
                        }),
                        0,
                    );
                } finally {
                    await prisma.externalSquads.delete({ where: { uuid: squad.uuid } });
                }
            } finally {
                releaseSave.resolve();
                releaseFetch.resolve();
                api.cacheSvc.onModuleDestroy();
                await api.mem.onModuleDestroy();
                api.redis.disconnect();
                await prisma.subscriptionTemplate.deleteMany({ where: { uuid } });
                await prisma.$disconnect();
            }
        },
    );

    it(
        'retries API invalidations with real Redis after a committed PostgreSQL update',
        { skip: !HAS_REAL_INFRA, timeout: 10_000 },
        async () => {
            const prisma = new PrismaClient({ datasourceUrl: TEST_DATABASE_URL });
            const api = makeRedisStack(TEST_REDIS_HOST!, TEST_REDIS_PORT);
            const observer = makeRedisStack(TEST_REDIS_HOST!, TEST_REDIS_PORT);
            await Promise.all([api.mem.onModuleInit(), observer.mem.onModuleInit()]);
            const repo = makeRepository(prisma);
            const uuid = randomUUID();
            const name = `recovery-${uuid}`;
            const key = CACHE_KEYS.SUBSCRIPTION_TEMPLATE(name, 'XRAY_JSON');
            const url = 'https://example.com/redis-recovery.json';
            const marker = { outbounds: [{ tag: 'new', protocol: 'freedom' }] };
            const update = repo.updateRemoteSyncStateIfUnchanged.bind(repo);
            repo.updateRemoteSyncStateIfUnchanged = async (params) => {
                const result = await update(params);
                if (params.nextSyncAt && result.updated) {
                    // Simulate a lost API-to-Redis connection after the real DB commit.
                    api.redis.disconnect();
                }
                return result;
            };
            const sync = new RemoteTemplateSyncService(
                repo,
                {
                    async fetch() {
                        return {
                            ok: true,
                            status: 200,
                            bodyText: JSON.stringify(marker),
                            etag: null,
                            lastModified: null,
                            finalUrl: url,
                        };
                    },
                } as unknown as SecureRemoteFetcherService,
                api.raw,
                api.cacheSvc,
            );

            try {
                await prisma.subscriptionTemplate.create({
                    data: {
                        uuid,
                        name,
                        templateType: 'XRAY_JSON',
                        templateJson: {},
                        remoteUrl: url,
                        remoteStatus: 'PENDING',
                    },
                });
                await observer.raw.set(key, { stale: true }, 60);
                assert.deepEqual(await observer.raw.get(key, true), { stale: true });
                assert.equal((await sync.syncTemplate(uuid, { trigger: 'manual' })).isOk, true);
                assert.deepEqual(
                    (await prisma.subscriptionTemplate.findUniqueOrThrow({ where: { uuid } }))
                        .templateJson,
                    marker,
                );
                assert.ok(api.cacheSvc.getPendingInvalidationCount() > 0);
                assert.deepEqual(await observer.raw.get(key, true), { stale: true });
                await api.redis.connect();

                const deadline = Date.now() + 3000;
                while (
                    (api.cacheSvc.getPendingInvalidationCount() > 0 || observer.mem.get(key)) &&
                    Date.now() < deadline
                ) {
                    await delay(20);
                }
                assert.equal(api.cacheSvc.getPendingInvalidationCount(), 0);
                assert.equal(observer.mem.get(key), undefined);
                assert.equal(await observer.raw.get(key), null);
            } finally {
                api.cacheSvc.onModuleDestroy();
                observer.cacheSvc.onModuleDestroy();
                await Promise.all([api.mem.onModuleDestroy(), observer.mem.onModuleDestroy()]);
                api.redis.disconnect();
                await observer.redis.del(
                    key,
                    INTERNAL_CACHE_KEYS.REMOTE_TEMPLATE_SYNC_LOCK(uuid),
                    INTERNAL_CACHE_KEYS.REMOTE_TEMPLATE_MANUAL_SYNC_RATE_LIMIT(uuid),
                );
                observer.redis.disconnect();
                await prisma.subscriptionTemplate.deleteMany({ where: { uuid } });
                await prisma.$disconnect();
            }
        },
    );

    it(
        'validates generated DigneZzZ client config using the official Xray binary',
        { skip: !HAS_XRAY_BINARY },
        async () => {
            const rawJson = process.env.TEST_DIGNEZZZ_CONFIG_PATH
                ? fs.readFileSync(process.env.TEST_DIGNEZZZ_CONFIG_PATH, 'utf8')
                : JSON.stringify(DIGNEZZZ_MOBILE_STRUCTURAL_FIXTURE);

            const parsed = safeParseJsonObject(rawJson);
            assert.equal(parsed.ok, true);
            if (!parsed.ok) return;

            assert.deepEqual(validateXrayJsonTemplate(parsed.value), { ok: true });

            const generator = new XrayJsonGeneratorService({
                getCachedTemplateByType: async () => parsed.value,
            } as never);
            const generatedRaw = await generator.generateConfig({
                hosts: [makeSampleHost()],
                isExtendedClient: false,
                mapperContext: {},
            });
            const configs = JSON.parse(generatedRaw) as Array<Record<string, unknown>>;
            assert.equal(configs.length, 1);

            const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rw-xray-test-'));
            try {
                const cfgPath = path.join(tmpDir, 'client.json');
                fs.writeFileSync(cfgPath, JSON.stringify(configs[0], null, 2));
                const output = execFileSync(
                    XRAY_BINARY_PATH!,
                    ['run', '-test', '-config', cfgPath],
                    {
                        env: {
                            ...process.env,
                            ...(process.env.XRAY_LOCATION_ASSET
                                ? { XRAY_LOCATION_ASSET: process.env.XRAY_LOCATION_ASSET }
                                : {}),
                        },
                        encoding: 'utf8',
                    },
                );
                assert.match(output, /Configuration OK\./);
            } finally {
                fs.rmSync(tmpDir, { recursive: true, force: true });
            }
        },
    );
});
