import { createHash } from 'node:crypto';

import {
    REMOTE_TEMPLATE_SYNC_STATUS,
    REMOTE_TEMPLATE_UPDATE_INTERVAL_MINUTES,
} from '@libs/contracts/constants';

const DEFAULT_JITTER_RATIO = 0.05;
const BASE_BACKOFF_MINUTES = 5;
const MAX_BACKOFF_EXPONENT = 8;
const MIN_BACKOFF_CAP_MINUTES = 360;
const MAX_ERROR_MESSAGE_LENGTH = 500;

export interface NextSyncOptions {
    jitterRatio?: number;
    random?: () => number;
}

function applyJitterMs(baseMs: number, options?: NextSyncOptions): number {
    const jitterRatio = options?.jitterRatio ?? DEFAULT_JITTER_RATIO;
    if (jitterRatio <= 0 || baseMs <= 0) {
        return baseMs;
    }

    const random = options?.random ?? Math.random;
    const factor = 1 + (random() * 2 - 1) * jitterRatio;
    return Math.max(60_000, Math.round(baseMs * factor));
}

export function isValidRemoteUpdateIntervalMinutes(value: number): boolean {
    return (
        Number.isInteger(value) &&
        value >= REMOTE_TEMPLATE_UPDATE_INTERVAL_MINUTES.MIN &&
        value <= REMOTE_TEMPLATE_UPDATE_INTERVAL_MINUTES.MAX
    );
}

/**
 * Computes the next scheduled synchronization timestamp for a successful check.
 */
export function computeNextSyncAt(
    now: Date,
    intervalMinutes: number,
    options?: NextSyncOptions,
): Date {
    const clampedMinutes = Math.min(
        REMOTE_TEMPLATE_UPDATE_INTERVAL_MINUTES.MAX,
        Math.max(REMOTE_TEMPLATE_UPDATE_INTERVAL_MINUTES.MIN, intervalMinutes),
    );
    const delayMs = applyJitterMs(clampedMinutes * 60_000, options);
    return new Date(now.getTime() + delayMs);
}

/**
 * Computes bounded exponential backoff for failed remote template sync attempts:
 * 5m, 10m, 20m, 40m, 80m, 160m, 320m... capped at max(intervalMinutes, 360m) and 1440m.
 */
export function computeFailureBackoffNextSyncAt(
    now: Date,
    baseIntervalMinutes: number,
    failureCount: number,
    options?: NextSyncOptions,
): Date {
    const safeFailures = Math.max(1, Math.floor(failureCount));
    const exponent = Math.min(safeFailures - 1, MAX_BACKOFF_EXPONENT);
    const rawMinutes = BASE_BACKOFF_MINUTES * Math.pow(2, exponent);
    const capMinutes = Math.min(
        REMOTE_TEMPLATE_UPDATE_INTERVAL_MINUTES.MAX,
        Math.max(baseIntervalMinutes, MIN_BACKOFF_CAP_MINUTES),
    );
    const delayMinutes = Math.min(rawMinutes, capMinutes);
    const delayMs = applyJitterMs(delayMinutes * 60_000, options);
    return new Date(now.getTime() + delayMs);
}

export function computeIntervalEditNextSyncAt(
    row: {
        remoteStatus: string | null;
        remoteLastCheckedAt: Date | null;
        remoteFailureCount: number;
    },
    intervalMinutes: number,
): Date {
    if (!row.remoteLastCheckedAt || row.remoteStatus === REMOTE_TEMPLATE_SYNC_STATUS.PENDING) {
        return new Date();
    }

    const noJitter = { jitterRatio: 0 };
    return row.remoteStatus === REMOTE_TEMPLATE_SYNC_STATUS.FAILED
        ? computeFailureBackoffNextSyncAt(
              row.remoteLastCheckedAt,
              intervalMinutes,
              row.remoteFailureCount,
              noJitter,
          )
        : computeNextSyncAt(row.remoteLastCheckedAt, intervalMinutes, noJitter);
}

function canonicalizeJsonValue(value: unknown): unknown {
    if (Array.isArray(value)) {
        return value.map(canonicalizeJsonValue);
    }
    if (value !== null && typeof value === 'object') {
        const record = value as Record<string, unknown>;
        const sorted: Record<string, unknown> = {};
        for (const key of Object.keys(record).sort()) {
            sorted[key] = canonicalizeJsonValue(record[key]);
        }
        return sorted;
    }
    return value;
}

/**
 * Produces a deterministic SHA-256 hex digest of a parsed JSON value,
 * independent of object key insertion order (compatible with PostgreSQL JSONB).
 */
export function computeCanonicalJsonSha256(value: unknown): string {
    return createHash('sha256')
        .update(JSON.stringify(canonicalizeJsonValue(value)))
        .digest('hex');
}

/**
 * Strips control characters and truncates error text so internal stack traces or huge payloads
 * are never stored or returned to API clients.
 */
export function sanitizeRemoteSyncError(error: unknown): string {
    const raw =
        typeof error === 'string'
            ? error
            : error instanceof Error
              ? error.message
              : 'Remote template synchronization failed';

    const firstLine = raw.split(/\r?\n/)[0] ?? '';
    let cleaned = '';
    for (let i = 0; i < firstLine.length; i += 1) {
        const code = firstLine.charCodeAt(i);
        cleaned += code <= 0x1f || code === 0x7f ? ' ' : firstLine[i];
    }
    cleaned = cleaned.trim();
    if (!cleaned) {
        return 'Remote template synchronization failed';
    }
    if (cleaned.length <= MAX_ERROR_MESSAGE_LENGTH) {
        return cleaned;
    }
    return `${cleaned.slice(0, MAX_ERROR_MESSAGE_LENGTH - 3)}...`;
}
