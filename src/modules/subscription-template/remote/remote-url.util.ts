import { isIP } from 'node:net';

import { isPublicIp } from './ip-address.util';

export const MAX_REMOTE_URL_LENGTH = 2048;

const BLOCKED_HOSTNAMES = new Set([
    'localhost',
    'localhost.localdomain',
    'ip6-localhost',
    'ip6-loopback',
    'metadata.google.internal',
    'metadata.goog',
    'metadata',
    'instance-data',
]);

const BLOCKED_HOSTNAME_SUFFIXES = [
    '.localhost',
    '.local',
    '.internal',
    '.localdomain',
    '.home.arpa',
];

const GITHUB_OWNER_REGEX = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/;
const GITHUB_REPO_REGEX = /^[A-Za-z0-9._-]+$/;

export type RemoteUrlValidationResult =
    | { ok: true; originalUrl: string; fetchUrl: string; isNormalizedGitHub: boolean }
    | { ok: false; reason: string };

export function stripBracketsAndTrailingDots(hostname: string): string {
    const trimmed = hostname.toLowerCase().replace(/\.+$/, '');
    return trimmed.startsWith('[') && trimmed.endsWith(']') ? trimmed.slice(1, -1) : trimmed;
}

export function isBlockedHostname(hostname: string): boolean {
    const normalized = stripBracketsAndTrailingDots(hostname);
    return (
        !normalized ||
        BLOCKED_HOSTNAMES.has(normalized) ||
        BLOCKED_HOSTNAME_SUFFIXES.some((suffix) => normalized.endsWith(suffix))
    );
}

function failUrl(reason: string): RemoteUrlValidationResult {
    return { ok: false, reason };
}

function normalizeGitHubBlobPath(
    url: URL,
): { ok: true; fetchUrl: string } | { ok: false; reason: string } {
    if (url.port !== '') {
        return { ok: false, reason: 'GitHub URL must not specify a custom port' };
    }

    const trimmedPath = url.pathname.startsWith('/')
        ? url.pathname.slice(1).replace(/\/+$/, '')
        : '';
    if (!trimmedPath || trimmedPath.includes('//')) {
        return {
            ok: false,
            reason: 'GitHub URL must point to a file (https://github.com/<owner>/<repo>/blob/<ref>/<path>)',
        };
    }

    const segments = trimmedPath.split('/');
    const [owner, repo, kind, ...refAndFileSegments] = segments;
    if (
        segments.length < 5 ||
        !GITHUB_OWNER_REGEX.test(owner) ||
        !GITHUB_REPO_REGEX.test(repo) ||
        repo === '.' ||
        repo === '..'
    ) {
        return { ok: false, reason: 'Invalid GitHub repository owner or name' };
    }

    if (kind !== 'blob' && kind !== 'raw') {
        return {
            ok: false,
            reason: 'GitHub URL must be a file blob/raw URL (https://github.com/<owner>/<repo>/blob/<ref>/<path>)',
        };
    }

    if (refAndFileSegments.length < 2) {
        return { ok: false, reason: 'GitHub blob URL must include both a git ref and a file path' };
    }

    const encodedSegments: string[] = [];
    for (const seg of refAndFileSegments) {
        let decoded: string;
        try {
            decoded = decodeURIComponent(seg);
        } catch {
            return { ok: false, reason: 'GitHub URL contains malformed percent-encoding' };
        }
        if (
            decoded === '' ||
            decoded === '.' ||
            decoded === '..' ||
            decoded.includes('/') ||
            decoded.includes('\\') ||
            decoded.includes('\0')
        ) {
            return { ok: false, reason: 'GitHub URL contains an invalid or unsafe path segment' };
        }
        encodedSegments.push(encodeURIComponent(decoded));
    }

    return {
        ok: true,
        fetchUrl: `https://raw.githubusercontent.com/${owner}/${repo}/${encodedSegments.join('/')}`,
    };
}

function hasControlCharsOrWhitespace(value: string): boolean {
    for (let i = 0; i < value.length; i += 1) {
        const code = value.charCodeAt(i);
        if (code <= 0x20 || code === 0x7f) return true;
    }
    return /\s/.test(value);
}

/**
 * Validates a remote subscription template URL and safely normalizes GitHub blob/raw URLs
 * to raw.githubusercontent.com URLs.
 */
export function validateAndNormalizeRemoteTemplateUrl(rawInput: string): RemoteUrlValidationResult {
    if (typeof rawInput !== 'string') {
        return failUrl('Remote template URL must be a string');
    }

    const trimmed = rawInput.trim();
    if (!trimmed) return failUrl('Remote template URL cannot be empty');
    if (trimmed.length > MAX_REMOTE_URL_LENGTH) {
        return failUrl(`Remote template URL must not exceed ${MAX_REMOTE_URL_LENGTH} characters`);
    }
    if (hasControlCharsOrWhitespace(trimmed)) {
        return failUrl('Remote template URL contains invalid whitespace or control characters');
    }

    let parsed: URL;
    try {
        parsed = new URL(trimmed);
    } catch {
        return failUrl('Invalid remote template URL syntax');
    }

    if (parsed.protocol !== 'https:') {
        return failUrl('Only HTTPS URLs are allowed for remote templates');
    }
    if (parsed.username !== '' || parsed.password !== '') {
        return failUrl('URL credentials (username/password) are not allowed');
    }
    if (parsed.hostname.includes('..') || parsed.hostname.startsWith('.')) {
        return failUrl('Remote template URL contains an invalid hostname');
    }

    const bareHost = stripBracketsAndTrailingDots(parsed.hostname);
    if (!bareHost) return failUrl('Remote template URL must include a valid host');
    if (isBlockedHostname(bareHost)) return failUrl('Target host is not allowed');
    if (isIP(bareHost) !== 0 && !isPublicIp(bareHost)) {
        return failUrl('Non-public IP addresses are not allowed');
    }

    // Re-parse bareHost without trailing dots to catch alternative IPv4 forms (e.g. 0x7f000001.)
    if (!bareHost.includes(':')) {
        try {
            const canonicalHost = stripBracketsAndTrailingDots(
                new URL(`https://${bareHost}`).hostname,
            );
            if (isBlockedHostname(canonicalHost)) return failUrl('Target host is not allowed');
            if (isIP(canonicalHost) !== 0 && !isPublicIp(canonicalHost)) {
                return failUrl('Non-public IP addresses are not allowed');
            }
        } catch {
            return failUrl('Remote template URL contains an invalid hostname');
        }
    }

    parsed.hash = '';
    const originalUrl = parsed.toString();
    if (originalUrl.length > MAX_REMOTE_URL_LENGTH) {
        return failUrl(
            `Normalized remote template URL must not exceed ${MAX_REMOTE_URL_LENGTH} characters`,
        );
    }

    if (bareHost === 'github.com' || bareHost === 'www.github.com') {
        const normalized = normalizeGitHubBlobPath(parsed);
        if (!normalized.ok) return normalized;
        if (normalized.fetchUrl.length > MAX_REMOTE_URL_LENGTH) {
            return failUrl(
                `Normalized remote template URL must not exceed ${MAX_REMOTE_URL_LENGTH} characters`,
            );
        }
        return {
            ok: true,
            originalUrl,
            fetchUrl: normalized.fetchUrl,
            isNormalizedGitHub: true,
        };
    }

    return {
        ok: true,
        originalUrl,
        fetchUrl: originalUrl,
        isNormalizedGitHub: false,
    };
}

/**
 * Keeps only the origin when logging a URL.
 */
export function sanitizeUrlForLog(rawUrl: string): string {
    try {
        const parsed = new URL(rawUrl);
        return parsed.origin;
    } catch {
        return '[invalid-url]';
    }
}
