import assert from 'node:assert/strict';
import { it } from 'node:test';

import { CACHE_KEYS, SUBSCRIPTION_TEMPLATE_TYPE } from '@libs/contracts/constants';

import { SubscriptionTemplateCacheService } from '@modules/subscription-template/subscription-template-cache.service';

const params = {
    uuid: 'b6f03638-a12e-4559-98cf-9056221bc13f',
    templateType: SUBSCRIPTION_TEMPLATE_TYPE.XRAY_JSON,
    names: ['API template'],
};
const templateKey = CACHE_KEYS.SUBSCRIPTION_TEMPLATE(params.names[0], params.templateType);
const xrayKey = CACHE_KEYS.XRAY_JSON_TEMPLATE(params.uuid);

function deferred() {
    let resolve!: () => void;
    const promise = new Promise<void>((settle) => {
        resolve = settle;
    });
    return { promise, resolve };
}

it(
    'automatically retries API-process invalidations after Redis recovers',
    { timeout: 5000 },
    async (t) => {
        let offline = true;
        const keys = new Set([templateKey, xrayKey]);
        const drained = deferred();
        const cache = new SubscriptionTemplateCacheService({
            async del(key: string) {
                if (offline) throw new Error('Redis unavailable');
                keys.delete(key);
                if (keys.size === 0) drained.resolve();
            },
        } as never);
        t.after(() => cache.onModuleDestroy());

        assert.equal(await cache.invalidateTemplateCaches(params), false);
        assert.equal(cache.getPendingInvalidationCount(), 2);
        offline = false;
        await drained.promise;
        await cache.flushPendingInvalidations();
        assert.equal(cache.getPendingInvalidationCount(), 0);
    },
);

it(
    'does not overlap deferred flushes or drop a requeued key during an in-flight deletion',
    { timeout: 5000 },
    async (t) => {
        const started = deferred();
        const release = deferred();
        let mode: 'offline' | 'paused' | 'online' = 'offline';
        const deleted: string[] = [];
        let pausedDeletes = 0;
        const cache = new SubscriptionTemplateCacheService({
            async del(key: string) {
                if (mode === 'offline') throw new Error('Redis unavailable');
                if (mode === 'paused') {
                    pausedDeletes++;
                    started.resolve();
                    await release.promise;
                }
                deleted.push(key);
            },
        } as never);
        t.after(() => {
            release.resolve();
            cache.onModuleDestroy();
        });

        assert.equal(await cache.invalidateTemplateCaches(params), false);
        mode = 'paused';
        const first = cache.flushPendingInvalidations();
        await started.promise;
        const second = cache.flushPendingInvalidations();
        assert.equal(pausedDeletes, 1);

        mode = 'offline';
        assert.equal(await cache.invalidateTemplateCaches(params), false);
        mode = 'online';
        release.resolve();
        await Promise.all([first, second]);

        assert.ok(cache.getPendingInvalidationCount() > 0);
        deleted.length = 0;
        await cache.flushPendingInvalidations();
        assert.ok(deleted.includes(templateKey));
        assert.equal(cache.getPendingInvalidationCount(), 0);
    },
);

it('leaves Redis idle with an empty queue and cancels pending retries on shutdown', async (t) => {
    let calls = 0;
    const cache = new SubscriptionTemplateCacheService({
        async del() {
            calls++;
            throw new Error('Redis unavailable');
        },
    } as never);
    t.after(() => cache.onModuleDestroy());

    t.mock.timers.enable({ apis: ['setTimeout'] });
    t.mock.timers.tick(60_000);
    await cache.flushPendingInvalidations();
    assert.equal(calls, 0);
    t.mock.timers.reset();

    assert.equal(await cache.invalidateTemplateCaches(params), false);
    cache.onModuleDestroy();
    const callsAtShutdown = calls;
    assert.equal(cache.getPendingInvalidationCount(), 0);
    await cache.flushPendingInvalidations();
    assert.equal(calls, callsAtShutdown);
});

it('invalidates an exact persisted template name, including surrounding spaces', async (t) => {
    const name = ' API template ';
    const deleted: string[] = [];
    const cache = new SubscriptionTemplateCacheService({
        async del(key: string) {
            deleted.push(key);
        },
    } as never);
    t.after(() => cache.onModuleDestroy());

    assert.equal(await cache.invalidateTemplateCaches({ ...params, names: [name] }), true);
    assert.ok(deleted.includes(CACHE_KEYS.SUBSCRIPTION_TEMPLATE(name, params.templateType)));
    assert.ok(!deleted.includes(templateKey));
});

it(
    'bounds retries when Redis deletion commands are still outstanding',
    { timeout: 8000 },
    async (t) => {
        const release = deferred();
        const counts = new Map<string, number>();
        const cache = new SubscriptionTemplateCacheService({
            async del(key: string) {
                counts.set(key, (counts.get(key) ?? 0) + 1);
                await release.promise;
            },
        } as never);
        t.after(() => {
            release.resolve();
            cache.onModuleDestroy();
        });

        assert.equal(await cache.invalidateTemplateCaches(params), false);
        assert.deepEqual([...counts.values()], [1, 1]);
        release.resolve();
        await Promise.resolve();
        await cache.flushPendingInvalidations();
    },
);
