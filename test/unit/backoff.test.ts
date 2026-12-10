import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { REMOTE_TEMPLATE_UPDATE_INTERVAL_MINUTES } from '@libs/contracts/constants';
import { SubscriptionTemplateRemoteSourceSchema } from '@libs/contracts/models';

import {
    computeCanonicalJsonSha256,
    computeFailureBackoffNextSyncAt,
    computeNextSyncAt,
    isValidRemoteUpdateIntervalMinutes,
    sanitizeRemoteSyncError,
} from '@modules/subscription-template/remote/remote-template-backoff.util';

describe('remote-template-backoff & interval validation', () => {
    it('validates allowed update intervals both in helper and Zod schema', () => {
        for (const valid of [15, 60, 360, 720, 1440]) {
            assert.equal(isValidRemoteUpdateIntervalMinutes(valid), true);
            assert.equal(
                SubscriptionTemplateRemoteSourceSchema.safeParse({
                    url: 'https://example.com/config.json',
                    updateIntervalMinutes: valid,
                }).success,
                true,
            );
        }

        for (const invalid of [0, -10, 5, 14, 1441, 15.5, Number.NaN]) {
            assert.equal(isValidRemoteUpdateIntervalMinutes(invalid), false);
            assert.equal(
                SubscriptionTemplateRemoteSourceSchema.safeParse({
                    url: 'https://example.com/config.json',
                    updateIntervalMinutes: invalid,
                }).success,
                false,
            );
        }

        assert.equal(REMOTE_TEMPLATE_UPDATE_INTERVAL_MINUTES.DEFAULT, 360);
    });

    it('computes bounded exponential backoff with jitter bounds', () => {
        const now = new Date('2026-12-10T12:00:00.000Z');

        const d1 = computeFailureBackoffNextSyncAt(now, 360, 1, { jitterRatio: 0 });
        const d2 = computeFailureBackoffNextSyncAt(now, 360, 2, { jitterRatio: 0 });
        const d3 = computeFailureBackoffNextSyncAt(now, 360, 3, { jitterRatio: 0 });
        const d10 = computeFailureBackoffNextSyncAt(now, 360, 10, { jitterRatio: 0 });
        const dLong = computeFailureBackoffNextSyncAt(now, 1440, 10, { jitterRatio: 0 });

        assert.equal(d1.getTime() - now.getTime(), 5 * 60_000);
        assert.equal(d2.getTime() - now.getTime(), 10 * 60_000);
        assert.equal(d3.getTime() - now.getTime(), 20 * 60_000);
        assert.equal(d10.getTime() - now.getTime(), 360 * 60_000);
        assert.equal(dLong.getTime() - now.getTime(), 1280 * 60_000);

        const minJitter = computeNextSyncAt(now, 60, { jitterRatio: 0.05, random: () => 0 });
        const maxJitter = computeNextSyncAt(now, 60, { jitterRatio: 0.05, random: () => 1 });
        assert.equal(minJitter.getTime() - now.getTime(), 57 * 60_000);
        assert.equal(maxJitter.getTime() - now.getTime(), 63 * 60_000);
    });

    it('sanitizes control characters and multi-line stack traces', () => {
        const sanitized = sanitizeRemoteSyncError(new Error('Boom\u0000\n    at internal.ts:12:3'));
        assert.equal(sanitized, 'Boom');
        const longMsg = sanitizeRemoteSyncError('x'.repeat(600));
        assert.equal(longMsg.length, 500);
        assert.ok(longMsg.endsWith('...'));
    });

    it('computes canonical JSON SHA-256 independent of object key order while preserving array order', () => {
        const a = { z: 1, a: { d: 4, c: [1, 2] } };
        const b = { a: { c: [1, 2], d: 4 }, z: 1 };
        const c = { a: { c: [2, 1], d: 4 }, z: 1 };

        assert.equal(computeCanonicalJsonSha256(a), computeCanonicalJsonSha256(b));
        assert.notEqual(computeCanonicalJsonSha256(a), computeCanonicalJsonSha256(c));
    });
});
