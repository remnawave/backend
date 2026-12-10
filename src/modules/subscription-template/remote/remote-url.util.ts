import { isIP } from 'node:net';

import { isPublicIp } from './ip-address.util';

const MAX_REMOTE_URL_LENGTH = 2048;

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
    | {
          ok: true;
          originalUrl: string;
          fetchUrl: string;
          isNormalizedGitHub: boolean;
      }
    | {
          ok: false;
          reason: string;
      };

export function stripBracketsAndTrailingDots(hostname: string): string {
    const trimmed = hostname.toLowerCase().replace(/\.+$/, '');
    if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
        return trimmed.slice(1, -1);
    }
    return trimmed;
}

export function isBlockedHostname(hostname: string): boolean {
    const normalized = stripBracketsAndTrailingDots(hostname);
    if (!normalized) {
        return true;
    }

    if (BLOCKED_HOSTNAMES.has(normalized)) {
        return true;
    }

    return BLOCKED_HOSTNAME_SUFFIXES.some((suffix) => normalized.endsWith(suffix));
}

function normalizeGitHubBlobPath(
    url: URL,
): { ok: true; fetchUrl: string } | { ok: false; reason: string } {
    if (url.port !== '') {
        return { ok: false, reason: 'GitHub URL must not specify a custom port' };
    }

    // Reject consecutive empty segments (e.g. //) to avoid ambiguous ref/path parsing
    const rawPath = url.pathname;
    if (!rawPath.startsWith('/')) {
        return { ok: false, reason: 'Invalid GitHub URL path' };
    }

    const trimmedPath = rawPath.slice(1).replace(/\/+$/, '');
    if (!trimmedPath || trimmedPath.includes('//')) {
        return {
            ok: false,
            reason: 'GitHub URL must point to a file (https://github.com/<owner>/<repo>/blob/<ref>/<path>)',
        };
    }

    const segments = trimmedPath.split('/');
    if (segments.length < 5) {
        return {
            ok: false,
            reason: 'GitHub URL must point to a file (https://github.com/<owner>/<repo>/blob/<ref>/<path>)',
        };
    }

    const [owner, repo, kind, ...refAndFileSegments] = segments;

    if (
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
        return {
            ok: false,
            reason: 'GitHub blob URL must include both a git ref and a file path',
        };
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
        if (code <= 0x20 || code === 0x7f) {
            return true;
        }
    }
    return /\s/.test(value);
}

/**
 * Validates a user-provided remote subscription template URL and safely normalizes
 * GitHub blob/raw URLs to raw.githubusercontent.com URLs.
 */
export function validateAndNormalizeRemoteTemplateUrl(rawInput: string): RemoteUrlValidationResult {
    if (typeof rawInput !== 'string') {
        return { ok: false, reason: 'Remote template URL must be a string' };
    }

    const trimmed = rawInput.trim();
    if (!trimmed) {
        return { ok: false, reason: 'Remote template URL cannot be empty' };
    }

    if (trimmed.length > MAX_REMOTE_URL_LENGTH) {
        return {
            ok: false,
            reason: `Remote template URL must not exceed ${MAX_REMOTE_URL_LENGTH} characters`,
        };
    }

    // Reject control characters and embedded whitespace
    if (hasControlCharsOrWhitespace(trimmed)) {
        return {
            ok: false,
            reason: 'Remote template URL contains invalid whitespace or control characters',
        };
    }

    let parsed: URL;
    try {
        parsed = new URL(trimmed);
    } catch {
        return { ok: false, reason: 'Invalid remote template URL syntax' };
    }

    if (parsed.protocol !== 'https:') {
        return { ok: false, reason: 'Only HTTPS URLs are allowed for remote templates' };
    }

    if (parsed.username !== '' || parsed.password !== '') {
        return { ok: false, reason: 'URL credentials (username/password) are not allowed' };
    }

    if (
        parsed.hostname.includes('..') ||
        parsed.hostname.startsWith('.') ||
        parsed.hostname.endsWith('..')
    ) {
        return { ok: false, reason: 'Remote template URL contains an invalid hostname' };
    }

    const bareHost = stripBracketsAndTrailingDots(parsed.hostname);
    if (!bareHost) {
        return { ok: false, reason: 'Remote template URL must include a valid host' };
    }

    if (isBlockedHostname(bareHost)) {
        return { ok: false, reason: 'Target host is not allowed' };
    }

    if (isIP(bareHost) !== 0 && !isPublicIp(bareHost)) {
        return { ok: false, reason: 'Non-public IP addresses are not allowed' };
    }

    // Re-parse bareHost without trailing dots to catch alternative IPv4 notations (e.g. 0x7f000001.)
    if (!bareHost.includes(':')) {
        try {
            const reparsed = new URL(`https://${bareHost}`);
            const canonicalHost = stripBracketsAndTrailingDots(reparsed.hostname);
            if (isBlockedHostname(canonicalHost)) {
                return { ok: false, reason: 'Target host is not allowed' };
            }
            if (isIP(canonicalHost) !== 0 && !isPublicIp(canonicalHost)) {
                return { ok: false, reason: 'Non-public IP addresses are not allowed' };
            }
        } catch {
            return { ok: false, reason: 'Remote template URL contains an invalid hostname' };
        }
    }

    // Never send URL fragments over the wire
    parsed.hash = '';

    if (bareHost === 'github.com' || bareHost === 'www.github.com') {
        const normalized = normalizeGitHubBlobPath(parsed);
        if (!normalized.ok) {
            return normalized;
        }
        return {
            ok: true,
            originalUrl: parsed.toString(),
            fetchUrl: normalized.fetchUrl,
            isNormalizedGitHub: true,
        };
    }

    return {
        ok: true,
        originalUrl: parsed.toString(),
        fetchUrl: parsed.toString(),
        isNormalizedGitHub: false,
    };
}

/**
 * Redacts query parameters and credentials from a URL before logging.
 */
export function sanitizeUrlForLog(rawUrl: string): string {
    try {
        const parsed = new URL(rawUrl);
        return `${parsed.origin}${parsed.pathname}`;
    } catch {
        return '[invalid-url]';
    }
}
