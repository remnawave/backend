// Run with TEST_DATABASE_URL (migrated disposable Postgres), TEST_REDIS_URL and tsx --test.
import { PrismaClient } from '@prisma/client';
import { Job } from 'bullmq';
import Redis from 'ioredis';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';

import { CommandBus } from '@nestjs/cqrs';

import { TypedConfigService } from '@common/config/app-config';
import { EXPORT_TO_STREAM_KEYS, INTERNAL_CACHE_KEYS } from '@libs/contracts/constants';

import {
    BulkUpsertUserHistoryEntryCommand,
    BulkUpsertUserHistoryEntryHandler,
} from '@modules/nodes-user-usage-history/commands/bulk-upsert-user-history-entry';
import { NodesUserUsageHistoryRepository } from '@modules/nodes-user-usage-history/repositories/nodes-user-usage-history.repository';

import { PushFromRedisJobNames } from '@queue/push-from-redis/enums';
import { PushFromRedisQueueProcessor } from '@queue/push-from-redis/push-from-redis.processor';
import { UsageHistoryBuffer } from '@queue/push-from-redis/usage-history-buffer';

const { TEST_DATABASE_URL, TEST_REDIS_URL } = process.env;

test('user usage history', { skip: !TEST_DATABASE_URL || !TEST_REDIS_URL }, async (t) => {
    const prefix = randomUUID();
    const db = new PrismaClient({ datasourceUrl: TEST_DATABASE_URL });
    const redis = new Redis(TEST_REDIS_URL!, { keyPrefix: prefix + ':' });
    const node = await db.nodes.create({ data: { name: prefix, address: prefix } });
    const redisKey = INTERNAL_CACHE_KEYS.NODE_USER_USAGE(node.id);
    const stream = EXPORT_TO_STREAM_KEYS.USER_USAGE;
    const job = { name: PushFromRedisJobNames.recordUserUsage, data: { redisKey } } as Job;
    const buffer = new UsageHistoryBuffer(redis, redisKey);
    t.after(async () => {
        const keys = await redis.keys(prefix + ':*');
        if (keys.length) await redis.del(...keys.map((k) => k.slice(prefix.length + 1)));
        redis.disconnect();
        await db.nodes.delete({ where: { id: node.id } });
        await db.users.deleteMany({ where: { username: { startsWith: prefix } } });
        await db.$disconnect();
    });

    const user = await db.users.create({
        data: {
            username: prefix,
            shortUuid: prefix,
            expireAt: new Date(),
            trojanPassword: prefix,
            ssPassword: prefix,
            vlessUuid: prefix,
        },
    });
    const repo = new NodesUserUsageHistoryRepository({ tx: db } as never, {} as never, {} as never);
    const handler = new BulkUpsertUserHistoryEntryHandler(repo);
    const processJob = (
        execute: (command: BulkUpsertUserHistoryEntryCommand) => Promise<void> = (command) =>
            handler.execute(command),
        disabled = false,
        exportEnabled = true,
    ) => {
        const config = {
            SERVICE_DISABLE_USER_USAGE_RECORDS: disabled,
            EXPORT_TO_STREAM_ENABLED: exportEnabled,
            EXPORT_TO_STREAM_MAXLEN: 100,
        };
        return new PushFromRedisQueueProcessor({ execute } as CommandBus, redis, {
            getOrThrow: (k: keyof typeof config) => config[k],
        } as TypedConfigService).process(job);
    };
    const total = async () =>
        (
            await db.nodesUserUsageHistory.aggregate({
                where: { nodeId: node.id },
                _sum: { totalBytes: true },
            })
        )._sum.totalBytes;

    await t.test(
        'a failed SQL statement rolls back its receipt and leaves the batch pending',
        async () => {
            await redis.hset(redisKey, user.id.toString(), '100');
            const batch = (await buffer.claim(true))!;
            await assert.rejects(
                processJob(async (command) => {
                    // Two rows touching the same key force PostgreSQL to abort the upsert.
                    command.userUsageHistoryList.push(command.userUsageHistoryList[0]);
                    await handler.execute(command);
                }),
                /21000/,
            );
            assert.equal(
                await db.nodesUserUsageBatches.findUnique({ where: { id: batch.id } }),
                null,
            );
            assert.equal((await buffer.claim(false))?.id, batch.id);
            assert.equal(await redis.xlen(stream), 0);
            await processJob();
            assert.equal(await total(), 100n);
            assert.equal(await redis.xlen(stream), 1);
        },
    );

    await t.test(
        'commit followed by lost reply, concurrent retry and new live increments',
        async () => {
            await redis.hset(redisKey, user.id.toString(), '200');
            await assert.rejects(
                processJob(async (command) => {
                    await handler.execute(command);
                    throw new Error('lost reply');
                }),
                /lost reply/,
            );
            assert.equal(await total(), 300n);
            const pending = (await buffer.claim(false))!;
            await redis.hincrby(redisKey, user.id.toString(), 300);
            await Promise.all([processJob(), processJob()]);
            assert.equal(await total(), 600n);
            assert.equal(await redis.xlen(stream), 3);
            assert.equal(await buffer.acknowledge(pending.id, node.id, 100, 'stale'), 0);
            assert.equal(await redis.xlen(stream), 3);
            assert.equal(await buffer.claim(true), null);
        },
    );

    await t.test('resume the second batch without replaying the first', async () => {
        const fields = Object.fromEntries(
            Array.from({ length: 5001 }, (_, i) => [String(-i - 1), '1']),
        );
        await redis.hset(redisKey, fields);
        let calls = 0;
        const seen = new Set<bigint>();
        const record = async (c: BulkUpsertUserHistoryEntryCommand) => {
            if (++calls === 2) throw new Error('second batch');
            for (const row of c.userUsageHistoryList) seen.add(row.userId);
        };
        await assert.rejects(processJob(record, false, false), /second batch/);
        assert.equal(seen.size, 5000);
        await processJob(record, false, false);
        assert.equal(calls, 3);
        assert.equal(seen.size, 5001);
        assert.equal(await redis.xlen(stream), 3);
    });

    await t.test('failed stream append after SQL commit can be retried', async () => {
        await redis.del(stream);
        await redis.set(stream, 'wrong type');
        await redis.hset(redisKey, user.id.toString(), '25');
        await assert.rejects(processJob(), /WRONGTYPE/);
        assert.equal(await total(), 625n);
        await redis.del(stream);
        await processJob();
        assert.equal(await total(), 625n);
        assert.equal(await redis.xlen(stream), 1);
    });

    await t.test('stream-only mode preserves large integers', async () => {
        await redis.hset(redisKey, '9007199254740993', '9007199254740995');
        await processJob(async () => assert.fail('unexpected SQL'), true);
        const [[, fields]] = await redis.xrevrange(stream, '+', '-', 'COUNT', 1);
        assert.equal(fields[fields.indexOf('records') + 1], '9007199254740993:9007199254740995');
    });
});
