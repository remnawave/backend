import type { LookupAddress, LookupOptions } from 'node:dns';
import type { ClientRequest, IncomingMessage } from 'node:http';
import type { RequestOptions } from 'node:https';

import dns from 'node:dns';
import https from 'node:https';
import { isIP } from 'node:net';
import { Transform } from 'node:stream';
import zlib from 'node:zlib';

import { Inject, Injectable, Logger, Optional } from '@nestjs/common';

import { isPublicIp } from './ip-address.util';
import {
    sanitizeUrlForLog,
    stripBracketsAndTrailingDots,
    validateAndNormalizeRemoteTemplateUrl,
} from './remote-url.util';

export const REMOTE_FETCHER_OPTIONS = Symbol('REMOTE_FETCHER_OPTIONS');

export const DEFAULT_REMOTE_FETCH_MAX_BYTES = 5 * 1024 * 1024; // 5 MiB
export const DEFAULT_REMOTE_FETCH_TIMEOUT_MS = 15_000;
export const DEFAULT_REMOTE_DNS_TIMEOUT_MS = 5_000;
export const DEFAULT_REMOTE_MAX_REDIRECTS = 3;

const MAX_ETAG_HEADER_LENGTH = 512;
const MAX_LAST_MODIFIED_HEADER_LENGTH = 128;
const MAX_LOCATION_HEADER_LENGTH = 2049;

export type DnsLookupAllFn = (
    hostname: string,
    options: LookupOptions & { all: true },
) => Promise<LookupAddress[]>;

export type HttpsRequestFn = (
    options: RequestOptions,
    callback: (res: IncomingMessage) => void,
) => ClientRequest;

export interface SecureRemoteFetcherOptions {
    maxBytes?: number;
    timeoutMs?: number;
    dnsTimeoutMs?: number;
    maxRedirects?: number;
    dnsLookup?: DnsLookupAllFn;
    httpsRequest?: HttpsRequestFn;
}

export type RemoteFetchFailureCode =
    | 'SSRF_BLOCKED'
    | 'DNS_ERROR'
    | 'TIMEOUT'
    | 'TLS_ERROR'
    | 'HTTP_ERROR'
    | 'REDIRECT_ERROR'
    | 'SIZE_LIMIT_EXCEEDED'
    | 'NETWORK_ERROR';

export type RemoteFetchResult =
    | {
          ok: true;
          status: 200;
          bodyText: string;
          etag: string | null;
          lastModified: string | null;
          finalUrl: string;
      }
    | {
          ok: true;
          status: 304;
          etag: string | null;
          lastModified: string | null;
          finalUrl: string;
      }
    | {
          ok: false;
          code: RemoteFetchFailureCode;
          message: string;
          httpStatus?: number;
      };

class FetchFailureError extends Error {
    constructor(
        public readonly code: RemoteFetchFailureCode,
        message: string,
        public readonly httpStatus?: number,
    ) {
        super(message);
    }
}

const REDIRECT_STATUS_CODES = new Set([301, 302, 303, 307, 308]);

const TLS_ERROR_CODES = new Set([
    'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
    'CERT_HAS_EXPIRED',
    'CERT_NOT_YET_VALID',
    'DEPTH_ZERO_SELF_SIGNED_CERT',
    'SELF_SIGNED_CERT_IN_CHAIN',
    'ERR_TLS_CERT_ALTNAME_INVALID',
    'ERR_SSL_WRONG_VERSION_NUMBER',
    'HANDSHAKE_FAILED',
]);

function isPrintableAscii(value: string): boolean {
    for (let i = 0; i < value.length; i += 1) {
        const code = value.charCodeAt(i);
        if (code < 0x20 || code > 0x7e) {
            return false;
        }
    }
    return true;
}

function pickHeaderString(
    value: string | string[] | undefined,
    maxLength: number,
    requirePrintableAscii = false,
): string | null {
    const raw =
        typeof value === 'string'
            ? value
            : Array.isArray(value) && typeof value[0] === 'string'
              ? value[0]
              : null;

    if (!raw) {
        return null;
    }

    const trimmed = raw.trim();
    if (trimmed.length === 0) {
        return null;
    }

    if (requirePrintableAscii && !isPrintableAscii(trimmed)) {
        return null;
    }

    return trimmed.slice(0, maxLength);
}

function classifyNetworkError(err: unknown): { code: RemoteFetchFailureCode; message: string } {
    if (err instanceof FetchFailureError) {
        return { code: err.code, message: err.message };
    }

    const code =
        typeof err === 'object' && err !== null && 'code' in err
            ? String((err as { code?: unknown }).code)
            : '';

    if (code === 'ERR_BUFFER_TOO_LARGE') {
        return {
            code: 'SIZE_LIMIT_EXCEEDED',
            message: 'Remote template exceeds maximum allowed decompressed size',
        };
    }

    if (code === 'ETIMEDOUT' || code === 'ESOCKETTIMEDOUT' || code === 'ABORT_ERR') {
        return { code: 'TIMEOUT', message: 'Remote template request timed out' };
    }

    if (TLS_ERROR_CODES.has(code) || code.startsWith('ERR_TLS_') || code.startsWith('ERR_SSL_')) {
        return { code: 'TLS_ERROR', message: 'TLS certificate validation failed for remote host' };
    }

    if (code === 'ENOTFOUND' || code === 'EAI_AGAIN' || code === 'EAI_FAIL' || code === 'ENODATA') {
        return { code: 'DNS_ERROR', message: 'Failed to resolve remote template hostname' };
    }

    return { code: 'NETWORK_ERROR', message: 'Failed to connect to remote template server' };
}

@Injectable()
export class SecureRemoteFetcherService {
    private readonly logger = new Logger(SecureRemoteFetcherService.name);
    private readonly maxBytes: number;
    private readonly timeoutMs: number;
    private readonly dnsTimeoutMs: number;
    private readonly maxRedirects: number;
    private readonly dnsLookup: DnsLookupAllFn;
    private readonly httpsRequest: HttpsRequestFn;

    constructor(
        @Optional()
        @Inject(REMOTE_FETCHER_OPTIONS)
        options?: SecureRemoteFetcherOptions,
    ) {
        this.maxBytes = options?.maxBytes ?? DEFAULT_REMOTE_FETCH_MAX_BYTES;
        this.timeoutMs = options?.timeoutMs ?? DEFAULT_REMOTE_FETCH_TIMEOUT_MS;
        this.dnsTimeoutMs = options?.dnsTimeoutMs ?? DEFAULT_REMOTE_DNS_TIMEOUT_MS;
        this.maxRedirects = options?.maxRedirects ?? DEFAULT_REMOTE_MAX_REDIRECTS;
        this.dnsLookup =
            options?.dnsLookup ??
            ((hostname, opts) => dns.promises.lookup(hostname, opts) as Promise<LookupAddress[]>);
        this.httpsRequest = options?.httpsRequest ?? ((reqOpts, cb) => https.request(reqOpts, cb));
    }

    public async fetch(
        targetUrl: string,
        options?: { etag?: string | null; lastModified?: string | null },
    ): Promise<RemoteFetchResult> {
        const deadlineAt = Date.now() + this.timeoutMs;
        const visitedUrls = new Set<string>();

        let currentUrl = targetUrl;
        let initialOrigin: string | null = null;

        for (let hop = 0; hop <= this.maxRedirects; hop += 1) {
            const remainingMs = deadlineAt - Date.now();
            if (remainingMs <= 0) {
                return { ok: false, code: 'TIMEOUT', message: 'Remote template request timed out' };
            }

            const validatedUrl = validateAndNormalizeRemoteTemplateUrl(currentUrl);
            if (!validatedUrl.ok) {
                return { ok: false, code: 'SSRF_BLOCKED', message: validatedUrl.reason };
            }

            if (visitedUrls.has(validatedUrl.fetchUrl)) {
                return {
                    ok: false,
                    code: 'REDIRECT_ERROR',
                    message: 'Redirect loop detected while fetching remote template',
                };
            }
            visitedUrls.add(validatedUrl.fetchUrl);

            const parsed = new URL(validatedUrl.fetchUrl);
            if (initialOrigin === null) {
                initialOrigin = parsed.origin;
            }

            const bareHost = stripBracketsAndTrailingDots(parsed.hostname);
            let validatedAddresses: LookupAddress[];

            try {
                validatedAddresses = await this.resolveAndValidateHost(
                    bareHost,
                    Math.min(this.dnsTimeoutMs, remainingMs),
                );
            } catch (err) {
                const classified = classifyNetworkError(err);
                return { ok: false, code: classified.code, message: classified.message };
            }

            const sendConditionals = parsed.origin === initialOrigin;
            const hopResult = await this.performSingleHop(parsed, bareHost, validatedAddresses, {
                deadlineAt,
                etag: sendConditionals ? (options?.etag ?? null) : null,
                lastModified: sendConditionals ? (options?.lastModified ?? null) : null,
            });

            if (hopResult.kind === 'redirect') {
                if (hop >= this.maxRedirects) {
                    return {
                        ok: false,
                        code: 'REDIRECT_ERROR',
                        message: `Exceeded maximum redirect limit (${this.maxRedirects})`,
                    };
                }

                let nextUrl: URL;
                try {
                    nextUrl = new URL(hopResult.location, validatedUrl.fetchUrl);
                } catch {
                    return {
                        ok: false,
                        code: 'REDIRECT_ERROR',
                        message: 'Remote server returned an invalid redirect location',
                    };
                }

                currentUrl = nextUrl.toString();
                continue;
            }

            return hopResult.result;
        }

        return {
            ok: false,
            code: 'REDIRECT_ERROR',
            message: `Exceeded maximum redirect limit (${this.maxRedirects})`,
        };
    }

    private async resolveAndValidateHost(
        bareHost: string,
        timeoutMs: number,
    ): Promise<LookupAddress[]> {
        const ipVersion = isIP(bareHost);
        if (ipVersion !== 0) {
            if (!isPublicIp(bareHost)) {
                throw new FetchFailureError(
                    'SSRF_BLOCKED',
                    'Non-public IP addresses are not allowed',
                );
            }
            return [{ address: bareHost, family: ipVersion }];
        }

        let timer: ReturnType<typeof setTimeout> | undefined;
        let addresses: LookupAddress[];

        try {
            addresses = await Promise.race([
                this.dnsLookup(bareHost, { all: true, verbatim: true }),
                new Promise<never>((_, reject) => {
                    timer = setTimeout(() => {
                        reject(new FetchFailureError('TIMEOUT', 'DNS resolution timed out'));
                    }, timeoutMs);
                }),
            ]);
        } catch (err) {
            if (err instanceof FetchFailureError) {
                throw err;
            }
            throw new FetchFailureError('DNS_ERROR', 'Failed to resolve remote template hostname');
        } finally {
            if (timer) {
                clearTimeout(timer);
            }
        }

        if (!Array.isArray(addresses) || addresses.length === 0) {
            throw new FetchFailureError(
                'DNS_ERROR',
                'Remote template hostname returned no DNS records',
            );
        }

        for (const entry of addresses) {
            if (!entry || !isPublicIp(entry.address)) {
                this.logger.warn(
                    `Blocked remote template request to ${bareHost}: non-public DNS resolution`,
                );
                throw new FetchFailureError(
                    'SSRF_BLOCKED',
                    'Remote template host resolved to a non-public IP address',
                );
            }
        }

        return addresses;
    }

    private performSingleHop(
        parsed: URL,
        bareHost: string,
        validatedAddresses: LookupAddress[],
        opts: {
            deadlineAt: number;
            etag: string | null;
            lastModified: string | null;
        },
    ): Promise<
        { kind: 'redirect'; location: string } | { kind: 'done'; result: RemoteFetchResult }
    > {
        return new Promise((resolve) => {
            const remainingMs = opts.deadlineAt - Date.now();
            if (remainingMs <= 0) {
                resolve({
                    kind: 'done',
                    result: {
                        ok: false,
                        code: 'TIMEOUT',
                        message: 'Remote template request timed out',
                    },
                });
                return;
            }

            let settled = false;
            let activeReq: ClientRequest | null = null;
            let activeRes: IncomingMessage | null = null;
            let activeWireLimiter: Transform | null = null;
            let activeDecompressor: Transform | null = null;

            const cleanupStreams = () => {
                if (activeRes && activeWireLimiter) {
                    activeRes.unpipe(activeWireLimiter);
                }
                if (activeWireLimiter && activeDecompressor) {
                    activeWireLimiter.unpipe(activeDecompressor);
                }
                if (activeDecompressor && !activeDecompressor.destroyed) {
                    activeDecompressor.destroy();
                }
                if (activeWireLimiter && !activeWireLimiter.destroyed) {
                    activeWireLimiter.destroy();
                }
                if (activeRes && !activeRes.destroyed) {
                    activeRes.destroy();
                }
                if (activeReq && !activeReq.destroyed) {
                    activeReq.destroy();
                }
            };

            const finishDone = (result: RemoteFetchResult) => {
                if (settled) return;
                settled = true;
                clearTimeout(deadlineTimer);
                cleanupStreams();
                resolve({ kind: 'done', result });
            };

            const finishRedirect = (location: string) => {
                if (settled) return;
                settled = true;
                clearTimeout(deadlineTimer);
                cleanupStreams();
                resolve({ kind: 'redirect', location });
            };

            const deadlineTimer = setTimeout(() => {
                this.logger.warn(
                    `Remote template fetch timed out for ${sanitizeUrlForLog(parsed.toString())}`,
                );
                finishDone({
                    ok: false,
                    code: 'TIMEOUT',
                    message: 'Remote template request timed out',
                });
            }, remainingMs);

            // Pin DNS resolution asynchronously to the validated addresses to prevent DNS rebinding
            // and allow socket.once('lookup', ...) listeners to attach before callback delivery.
            const pinnedLookup = ((
                _hostname: string,
                lookupOpts:
                    | LookupOptions
                    | ((
                          err: NodeJS.ErrnoException | null,
                          address: string,
                          family: number,
                      ) => void),
                callback?: unknown,
            ) => {
                const cb = typeof lookupOpts === 'function' ? lookupOpts : callback;
                const optsObj = (
                    typeof lookupOpts === 'object' && lookupOpts !== null ? lookupOpts : {}
                ) as { all?: boolean; family?: number };

                if (typeof cb !== 'function') {
                    return;
                }

                const requestedFamily = optsObj.family;
                const matching =
                    requestedFamily === 4 || requestedFamily === 6
                        ? validatedAddresses.filter((a) => a.family === requestedFamily)
                        : validatedAddresses;

                process.nextTick(() => {
                    if (matching.length === 0) {
                        const err = Object.assign(new Error('No address for requested family'), {
                            code: 'ENOTFOUND',
                        });
                        if (optsObj.all) {
                            (cb as (err: NodeJS.ErrnoException, addrs: LookupAddress[]) => void)(
                                err,
                                [],
                            );
                        } else {
                            (
                                cb as (
                                    err: NodeJS.ErrnoException,
                                    addr: string,
                                    family: number,
                                ) => void
                            )(err, '', 0);
                        }
                        return;
                    }

                    if (optsObj.all) {
                        (cb as (err: null, addresses: LookupAddress[]) => void)(null, matching);
                        return;
                    }

                    const chosen = matching[0];
                    (cb as (err: null, address: string, family: number) => void)(
                        null,
                        chosen.address,
                        chosen.family,
                    );
                });
            }) as unknown as typeof dns.lookup;

            const headers: Record<string, string> = {
                'User-Agent': 'Remnawave-RemoteTemplateSync/1.0',
                Accept: 'application/json, text/plain;q=0.9, */*;q=0.1',
                'Accept-Encoding': 'gzip, deflate, br',
                Connection: 'close',
            };

            if (opts.etag && isPrintableAscii(opts.etag)) {
                headers['If-None-Match'] = opts.etag;
            }
            if (opts.lastModified && isPrintableAscii(opts.lastModified)) {
                headers['If-Modified-Since'] = opts.lastModified;
            }

            const requestOptions: RequestOptions = {
                protocol: 'https:',
                hostname: bareHost,
                port: parsed.port ? Number(parsed.port) : 443,
                path: `${parsed.pathname}${parsed.search}`,
                method: 'GET',
                agent: false, // Bypass global pool and avoid proxy env variables
                lookup: pinnedLookup,
                rejectUnauthorized: true,
                servername: isIP(bareHost) === 0 ? bareHost : undefined,
                headers,
            };

            try {
                activeReq = this.httpsRequest(requestOptions, (res) => {
                    activeRes = res;

                    res.on('error', (err) => {
                        const classified = classifyNetworkError(err);
                        finishDone({
                            ok: false,
                            code: classified.code,
                            message: classified.message,
                        });
                    });

                    const statusCode = res.statusCode ?? 0;

                    if (REDIRECT_STATUS_CODES.has(statusCode)) {
                        const locationHeader = pickHeaderString(
                            res.headers.location,
                            MAX_LOCATION_HEADER_LENGTH,
                        );
                        res.resume();
                        if (!locationHeader) {
                            finishDone({
                                ok: false,
                                code: 'REDIRECT_ERROR',
                                message: `Remote server returned HTTP ${statusCode} without a Location header`,
                            });
                            return;
                        }
                        finishRedirect(locationHeader);
                        return;
                    }

                    const etag = pickHeaderString(res.headers.etag, MAX_ETAG_HEADER_LENGTH, true);
                    const lastModified = pickHeaderString(
                        res.headers['last-modified'],
                        MAX_LAST_MODIFIED_HEADER_LENGTH,
                        true,
                    );

                    if (statusCode === 304) {
                        res.resume();
                        finishDone({
                            ok: true,
                            status: 304,
                            etag,
                            lastModified,
                            finalUrl: parsed.toString(),
                        });
                        return;
                    }

                    if (statusCode !== 200) {
                        res.resume();
                        finishDone({
                            ok: false,
                            code: 'HTTP_ERROR',
                            httpStatus: statusCode,
                            message: `Remote server responded with HTTP ${statusCode}`,
                        });
                        return;
                    }

                    const contentLengthHeader = pickHeaderString(res.headers['content-length'], 32);
                    if (contentLengthHeader) {
                        const declaredLength = Number(contentLengthHeader);
                        if (Number.isFinite(declaredLength) && declaredLength > this.maxBytes) {
                            finishDone({
                                ok: false,
                                code: 'SIZE_LIMIT_EXCEEDED',
                                message: `Remote template exceeds maximum allowed size (${this.maxBytes} bytes)`,
                            });
                            return;
                        }
                    }

                    const rawEncoding = pickHeaderString(
                        res.headers['content-encoding'],
                        64,
                    )?.toLowerCase();
                    let decompressor: Transform | null = null;

                    if (rawEncoding && rawEncoding !== 'identity') {
                        const zlibOpts = { maxOutputLength: this.maxBytes + 1 };
                        if (rawEncoding === 'gzip' || rawEncoding === 'x-gzip') {
                            decompressor = zlib.createGunzip(zlibOpts);
                        } else if (rawEncoding === 'deflate') {
                            decompressor = zlib.createInflate(zlibOpts);
                        } else if (rawEncoding === 'br') {
                            decompressor = zlib.createBrotliDecompress(zlibOpts);
                        } else {
                            finishDone({
                                ok: false,
                                code: 'NETWORK_ERROR',
                                message: 'Unsupported Content-Encoding from remote server',
                            });
                            return;
                        }
                    }

                    let rawByteCount = 0;
                    const maxBytes = this.maxBytes;
                    const wireLimiter = new Transform({
                        transform(chunk: Buffer, _encoding, cb) {
                            rawByteCount += chunk.length;
                            if (rawByteCount > maxBytes) {
                                cb(
                                    new FetchFailureError(
                                        'SIZE_LIMIT_EXCEEDED',
                                        `Remote template exceeds maximum allowed size (${maxBytes} bytes)`,
                                    ),
                                );
                                return;
                            }
                            cb(null, chunk);
                        },
                    });

                    activeWireLimiter = wireLimiter;
                    activeDecompressor = decompressor;

                    wireLimiter.on('error', (err) => {
                        const classified = classifyNetworkError(err);
                        finishDone({
                            ok: false,
                            code: classified.code,
                            message: classified.message,
                        });
                    });

                    const outputStream: Transform = decompressor ?? wireLimiter;
                    if (decompressor) {
                        decompressor.on('error', (err) => {
                            const classified = classifyNetworkError(err);
                            finishDone({
                                ok: false,
                                code:
                                    classified.code === 'SIZE_LIMIT_EXCEEDED'
                                        ? 'SIZE_LIMIT_EXCEEDED'
                                        : 'NETWORK_ERROR',
                                message:
                                    classified.code === 'SIZE_LIMIT_EXCEEDED'
                                        ? `Remote template exceeds maximum allowed size (${maxBytes} bytes)`
                                        : 'Failed to decompress remote template response',
                            });
                        });
                    }

                    let outputByteCount = 0;
                    const chunks: Buffer[] = [];

                    outputStream.on('data', (chunk: Buffer) => {
                        if (settled) return;
                        outputByteCount += chunk.length;
                        if (outputByteCount > maxBytes) {
                            finishDone({
                                ok: false,
                                code: 'SIZE_LIMIT_EXCEEDED',
                                message: `Remote template exceeds maximum allowed size (${maxBytes} bytes)`,
                            });
                            return;
                        }
                        chunks.push(chunk);
                    });

                    outputStream.on('end', () => {
                        if (settled) return;
                        finishDone({
                            ok: true,
                            status: 200,
                            bodyText: Buffer.concat(chunks).toString('utf8'),
                            etag,
                            lastModified,
                            finalUrl: parsed.toString(),
                        });
                    });

                    if (decompressor) {
                        res.pipe(wireLimiter).pipe(decompressor);
                    } else {
                        res.pipe(wireLimiter);
                    }
                });
            } catch (err) {
                const classified = classifyNetworkError(err);
                finishDone({ ok: false, code: classified.code, message: classified.message });
                return;
            }

            activeReq.on('socket', (socket) => {
                const verifySocketAddress = (addr: string | undefined, stage: string) => {
                    if (addr && !isPublicIp(addr)) {
                        this.logger.warn(
                            `Blocked remote socket at ${stage} for ${bareHost}: non-public remote IP`,
                        );
                        finishDone({
                            ok: false,
                            code: 'SSRF_BLOCKED',
                            message: 'Connection to a non-public IP address was blocked',
                        });
                    }
                };

                verifySocketAddress(socket.remoteAddress, 'socket');

                socket.once('lookup', (_err, address) => {
                    verifySocketAddress(address, 'lookup');
                });
                socket.once('connect', () => {
                    verifySocketAddress(socket.remoteAddress, 'connect');
                });
                socket.once('secureConnect', () => {
                    verifySocketAddress(socket.remoteAddress, 'secureConnect');
                });
            });

            activeReq.on('error', (err) => {
                const classified = classifyNetworkError(err);
                finishDone({ ok: false, code: classified.code, message: classified.message });
            });

            activeReq.end();
        });
    }
}
