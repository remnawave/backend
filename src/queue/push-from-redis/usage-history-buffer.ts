import Redis from 'ioredis';
import { randomUUID } from 'node:crypto';

import { EXPORT_TO_STREAM_KEYS, INTERNAL_CACHE_KEYS } from '@libs/contracts/constants';
import { USER_USAGE_STREAM_MESSAGE_VERSION } from '@libs/contracts/models';

// Freeze at most one new snapshot per run. A retry must reuse the exact same
// fields, even after a Redis restart or rehash (HSCAN cursors are not stable).
const CLAIM = `
local live, frozen, state = KEYS[1], KEYS[2], KEYS[3]
local started = 0
if redis.call('EXISTS', frozen) == 0 then
    if ARGV[1] == '0' or redis.call('EXISTS', live) == 0 then return nil end
    redis.call('RENAME', live, frozen)
    redis.call('DEL', state)
    redis.call('HSET', state, 'date', ARGV[2])
    redis.call('EXPIRE', frozen, ARGV[3])
    redis.call('EXPIRE', state, ARGV[3])
    started = 1
end

local date, id, fields = unpack(redis.call('HMGET', state, 'date', 'id', 'fields'))
if not date then return redis.error_reply('Missing usage snapshot metadata') end
if not id then
    id = ARGV[4]
    fields = cjson.encode(redis.call('HRANDFIELD', frozen, ARGV[5]))
    redis.call('HSET', state, 'id', id, 'fields', fields)
end
return {started, date, id, fields, redis.call('HMGET', frozen, unpack(cjson.decode(fields)))}
`;

// Fence stalled workers. Export and acknowledge in the same Redis operation,
// so a lost reply cannot duplicate a stream message or remove a newer batch.
const ACK = `
local frozen, state, stream = KEYS[1], KEYS[2], KEYS[3]
if redis.call('HGET', state, 'id') ~= ARGV[1] then return 0 end
local fields = cjson.decode(redis.call('HGET', state, 'fields'))
if ARGV[2] == '1' then
    redis.call('XADD', stream, 'MAXLEN', '~', ARGV[3], '*',
        'v', ARGV[4], 'nodeId', ARGV[5], 'ts', ARGV[6], 'records', ARGV[7])
end
redis.call('HDEL', frozen, unpack(fields))
if redis.call('EXISTS', frozen) == 0 then
    redis.call('DEL', state)
else
    redis.call('HDEL', state, 'id', 'fields')
end
return 1
`;

export class UsageHistoryBuffer {
    private readonly frozen: string;
    private readonly state: string;

    constructor(
        private readonly redis: Redis,
        private readonly key: string,
    ) {
        this.frozen = `${key}${INTERNAL_CACHE_KEYS.PROCESSING_POSTFIX}:v2`;
        this.state = `${this.frozen}:state`;
    }

    async claim(allowNew: boolean) {
        const result = (await this.redis.eval(
            CLAIM,
            3,
            this.key,
            this.frozen,
            this.state,
            allowNew ? '1' : '0',
            new Date().toISOString().slice(0, 10),
            7 * 86400, // Shorter than the SQL receipt retention.
            randomUUID(),
            5_000, // Below Lua's unpack limit.
        )) as [number, string, string, string, string[]] | null;
        if (!result) return null;

        const [started, date, id, fields, bytes] = result;
        const users: string[] = JSON.parse(fields);
        return { started, id, date, users, bytes };
    }

    async acknowledge(id: string, nodeId: bigint, maxLen: number, records?: string) {
        return this.redis.eval(
            ACK,
            3,
            this.frozen,
            this.state,
            EXPORT_TO_STREAM_KEYS.USER_USAGE,
            id,
            records ? '1' : '0',
            maxLen,
            USER_USAGE_STREAM_MESSAGE_VERSION,
            nodeId.toString(),
            new Date().toISOString(),
            records ?? '',
        );
    }
}
