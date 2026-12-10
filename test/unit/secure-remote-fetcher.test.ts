import type { ClientRequest, IncomingMessage } from 'node:http';
import type { RequestOptions } from 'node:https';

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { describe, it } from 'node:test';
import zlib from 'node:zlib';

import {
    DnsLookupAllFn,
    HttpsRequestFn,
    SecureRemoteFetcherService,
} from '@modules/subscription-template/remote/secure-remote-fetcher.service';

class MockClientRequest extends EventEmitter {
    public destroyed = false;
    public ended = false;

    end() {
        this.ended = true;
        return this;
    }

    destroy(err?: Error) {
        this.destroyed = true;
        if (err) {
            this.emit('error', err);
        }
        return this;
    }
}

class MockIncomingMessage extends PassThrough {
    public statusCode: number;
    public headers: Record<string, string | string[] | undefined>;
    public resumed = false;

    constructor(statusCode: number, headers: Record<string, string | string[] | undefined> = {}) {
        super();
        this.statusCode = statusCode;
        this.headers = headers;
    }

    override resume() {
        this.resumed = true;
        return super.resume();
    }
}

function createStubbedFetcher(params: {
    dnsLookup?: DnsLookupAllFn;
    httpsRequest?: HttpsRequestFn;
    maxBytes?: number;
    timeoutMs?: number;
    dnsTimeoutMs?: number;
    maxRedirects?: number;
}) {
    return new SecureRemoteFetcherService({
        maxBytes: params.maxBytes ?? 1024 * 1024,
        timeoutMs: params.timeoutMs ?? 2000,
        dnsTimeoutMs: params.dnsTimeoutMs ?? 500,
        maxRedirects: params.maxRedirects ?? 3,
        dnsLookup: params.dnsLookup ?? (async () => [{ address: '185.199.108.133', family: 4 }]),
        httpsRequest: params.httpsRequest,
    });
}

describe('SecureRemoteFetcherService', () => {
    it('pins DNS resolution so a second lookup / DNS rebinding cannot occur', async () => {
        let dnsCalls = 0;
        let seenLookupResult: string | null = null;
        let seenServername: string | undefined;
        let seenAgent: unknown;

        const fetcher = createStubbedFetcher({
            dnsLookup: async () => {
                dnsCalls += 1;
                if (dnsCalls === 1) {
                    return [{ address: '185.199.108.133', family: 4 }];
                }
                // If anything resolved a second time, it would return loopback!
                return [{ address: '127.0.0.1', family: 4 }];
            },
            httpsRequest: (opts: RequestOptions, cb) => {
                seenServername = opts.servername;
                seenAgent = opts.agent;
                const req = new MockClientRequest();

                queueMicrotask(() => {
                    const lookupFn = opts.lookup as unknown as (
                        host: string,
                        options: { all?: boolean },
                        callback: (
                            err: null,
                            addrs: Array<{ address: string; family: number }>,
                        ) => void,
                    ) => void;
                    lookupFn('raw.githubusercontent.com', { all: true }, (_err, addrs) => {
                        seenLookupResult = addrs[0]?.address ?? null;
                    });

                    const res = new MockIncomingMessage(200, {
                        etag: '"abc123"',
                        'last-modified': 'Wed, 01 Jan 2025 00:00:00 GMT',
                    });
                    cb(res as unknown as IncomingMessage);
                    res.end('{"outbounds":[{"tag":"direct","protocol":"freedom"}]}');
                });

                return req as unknown as ClientRequest;
            },
        });

        const result = await fetcher.fetch(
            'https://raw.githubusercontent.com/DigneZzZ/routing/main/v2ray/config-mobile.json',
        );

        assert.equal(dnsCalls, 1);
        assert.equal(seenLookupResult, '185.199.108.133');
        assert.equal(seenServername, 'raw.githubusercontent.com');
        assert.equal(seenAgent, false);
        assert.equal(result.ok, true);
        if (result.ok && result.status === 200) {
            assert.equal(result.etag, '"abc123"');
            assert.equal(result.lastModified, 'Wed, 01 Jan 2025 00:00:00 GMT');
        }
    });

    it('blocks when DNS returns any non-public IP address (including mixed results)', async () => {
        let httpCalled = false;
        const fetcher = createStubbedFetcher({
            dnsLookup: async () => [
                { address: '185.199.108.133', family: 4 },
                { address: '169.254.169.254', family: 4 },
            ],
            httpsRequest: () => {
                httpCalled = true;
                return new MockClientRequest() as unknown as ClientRequest;
            },
        });

        const result = await fetcher.fetch('https://rebind.example.com/config.json');
        assert.equal(httpCalled, false);
        assert.equal(result.ok, false);
        if (!result.ok) {
            assert.equal(result.code, 'SSRF_BLOCKED');
        }
    });

    it('blocks if socket remoteAddress connects to a non-public IP via lookup or connect', async () => {
        const fetcherConnect = createStubbedFetcher({
            httpsRequest: () => {
                const req = new MockClientRequest();
                queueMicrotask(() => {
                    const socket = new EventEmitter() as EventEmitter & { remoteAddress?: string };
                    req.emit('socket', socket);
                    socket.remoteAddress = '127.0.0.1';
                    socket.emit('connect');
                });
                return req as unknown as ClientRequest;
            },
        });

        const resConnect = await fetcherConnect.fetch('https://example.com/config.json');
        assert.equal(resConnect.ok, false);
        if (!resConnect.ok) {
            assert.equal(resConnect.code, 'SSRF_BLOCKED');
        }

        const fetcherLookup = createStubbedFetcher({
            httpsRequest: () => {
                const req = new MockClientRequest();
                queueMicrotask(() => {
                    const socket = new EventEmitter() as EventEmitter & { remoteAddress?: string };
                    req.emit('socket', socket);
                    socket.emit('lookup', null, '169.254.169.254');
                });
                return req as unknown as ClientRequest;
            },
        });

        const resLookup = await fetcherLookup.fetch('https://example.com/config.json');
        assert.equal(resLookup.ok, false);
        if (!resLookup.ok) {
            assert.equal(resLookup.code, 'SSRF_BLOCKED');
        }
    });

    it('blocks redirects to forbidden schemes or private addresses', async () => {
        const targets = [
            'http://example.com/downgrade.json',
            'https://127.0.0.1/secret.json',
            'https://169.254.169.254/latest/meta-data/',
            'https://localhost/internal.json',
        ];

        for (const location of targets) {
            const fetcher = createStubbedFetcher({
                httpsRequest: (_opts, cb) => {
                    const req = new MockClientRequest();
                    queueMicrotask(() => {
                        const res = new MockIncomingMessage(302, { location });
                        cb(res as unknown as IncomingMessage);
                    });
                    return req as unknown as ClientRequest;
                },
            });

            const result = await fetcher.fetch('https://example.com/start.json');
            assert.equal(result.ok, false, `Expected redirect to ${location} to be blocked`);
            if (!result.ok) {
                assert.equal(result.code, 'SSRF_BLOCKED');
            }
        }
    });

    it('detects redirect loops and enforces maximum redirects', async () => {
        const loopFetcher = createStubbedFetcher({
            httpsRequest: (opts, cb) => {
                const req = new MockClientRequest();
                queueMicrotask(() => {
                    const next =
                        opts.path === '/a.json'
                            ? 'https://example.com/b.json'
                            : 'https://example.com/a.json';
                    const res = new MockIncomingMessage(302, { location: next });
                    cb(res as unknown as IncomingMessage);
                });
                return req as unknown as ClientRequest;
            },
        });

        const loopResult = await loopFetcher.fetch('https://example.com/a.json');
        assert.equal(loopResult.ok, false);
        if (!loopResult.ok) {
            assert.equal(loopResult.code, 'REDIRECT_ERROR');
            assert.match(loopResult.message, /loop/i);
        }

        let hopIndex = 0;
        const maxRedirectFetcher = createStubbedFetcher({
            maxRedirects: 2,
            httpsRequest: (_opts, cb) => {
                const req = new MockClientRequest();
                queueMicrotask(() => {
                    hopIndex += 1;
                    const res = new MockIncomingMessage(302, {
                        location: `https://example.com/hop-${hopIndex}.json`,
                    });
                    cb(res as unknown as IncomingMessage);
                });
                return req as unknown as ClientRequest;
            },
        });

        const maxRes = await maxRedirectFetcher.fetch('https://example.com/hop-0.json');
        assert.equal(maxRes.ok, false);
        if (!maxRes.ok) {
            assert.equal(maxRes.code, 'REDIRECT_ERROR');
            assert.match(maxRes.message, /maximum redirect/i);
        }
    });

    it('handles DNS timeout and HTTP request timeout while destroying resources', async () => {
        const dnsTimeoutFetcher = createStubbedFetcher({
            dnsTimeoutMs: 40,
            timeoutMs: 200,
            dnsLookup: () => new Promise(() => {}),
        });

        const dnsTimeoutRes = await dnsTimeoutFetcher.fetch('https://slow-dns.example.com/a.json');
        assert.equal(dnsTimeoutRes.ok, false);
        if (!dnsTimeoutRes.ok) {
            assert.equal(dnsTimeoutRes.code, 'TIMEOUT');
        }

        const holder: { req?: MockClientRequest } = {};
        const httpTimeoutFetcher = createStubbedFetcher({
            timeoutMs: 50,
            httpsRequest: () => {
                const req = new MockClientRequest();
                holder.req = req;
                return req as unknown as ClientRequest;
            },
        });

        const httpTimeoutRes = await httpTimeoutFetcher.fetch(
            'https://slow-http.example.com/a.json',
        );
        assert.equal(httpTimeoutRes.ok, false);
        if (!httpTimeoutRes.ok) {
            assert.equal(httpTimeoutRes.code, 'TIMEOUT');
        }
        assert.equal(holder.req?.destroyed, true);
    });

    it('aborts oversized Content-Length, oversized streams, and gzip decompression bombs', async () => {
        // 1. Oversized Content-Length
        const clFetcher = createStubbedFetcher({
            maxBytes: 1024,
            httpsRequest: (_opts, cb) => {
                const req = new MockClientRequest();
                queueMicrotask(() => {
                    const res = new MockIncomingMessage(200, { 'content-length': '2048' });
                    cb(res as unknown as IncomingMessage);
                });
                return req as unknown as ClientRequest;
            },
        });
        const clRes = await clFetcher.fetch('https://example.com/huge.json');
        assert.equal(clRes.ok, false);
        if (!clRes.ok) assert.equal(clRes.code, 'SIZE_LIMIT_EXCEEDED');

        // 2. Oversized uncompressed stream
        const streamFetcher = createStubbedFetcher({
            maxBytes: 512,
            httpsRequest: (_opts, cb) => {
                const req = new MockClientRequest();
                queueMicrotask(() => {
                    const res = new MockIncomingMessage(200);
                    cb(res as unknown as IncomingMessage);
                    res.write(Buffer.alloc(300, 'a'));
                    res.write(Buffer.alloc(300, 'b'));
                    res.end();
                });
                return req as unknown as ClientRequest;
            },
        });
        const streamRes = await streamFetcher.fetch('https://example.com/stream.json');
        assert.equal(streamRes.ok, false);
        if (!streamRes.ok) assert.equal(streamRes.code, 'SIZE_LIMIT_EXCEEDED');

        // 3. Gzip bomb: compressed payload < maxBytes, decompressed payload > maxBytes
        const largeJson = JSON.stringify({ pad: 'x'.repeat(20_000) });
        const compressedBomb = zlib.gzipSync(Buffer.from(largeJson));
        assert.ok(compressedBomb.length < 1024);

        const bombFetcher = createStubbedFetcher({
            maxBytes: 1024,
            httpsRequest: (_opts, cb) => {
                const req = new MockClientRequest();
                queueMicrotask(() => {
                    const res = new MockIncomingMessage(200, {
                        'content-encoding': 'gzip',
                        'content-length': String(compressedBomb.length),
                    });
                    cb(res as unknown as IncomingMessage);
                    res.end(compressedBomb);
                });
                return req as unknown as ClientRequest;
            },
        });

        const bombRes = await bombFetcher.fetch('https://example.com/bomb.json');
        assert.equal(bombRes.ok, false);
        if (!bombRes.ok) assert.equal(bombRes.code, 'SIZE_LIMIT_EXCEEDED');
    });

    it('sends conditional headers and handles 304 Not Modified and sanitized HTTP errors', async () => {
        let sentHeaders: Record<string, string | string[] | undefined> = {};
        const fetcher304 = createStubbedFetcher({
            httpsRequest: (opts, cb) => {
                sentHeaders = (opts.headers ?? {}) as Record<string, string | string[] | undefined>;
                const req = new MockClientRequest();
                queueMicrotask(() => {
                    const res = new MockIncomingMessage(304, {
                        etag: '"v2"',
                    });
                    cb(res as unknown as IncomingMessage);
                });
                return req as unknown as ClientRequest;
            },
        });

        const res304 = await fetcher304.fetch('https://example.com/config.json', {
            etag: '"v1"',
            lastModified: 'Wed, 01 Jan 2025 00:00:00 GMT',
        });
        assert.equal(sentHeaders['If-None-Match'], '"v1"');
        assert.equal(sentHeaders['If-Modified-Since'], 'Wed, 01 Jan 2025 00:00:00 GMT');
        assert.deepEqual(res304, {
            ok: true,
            status: 304,
            etag: '"v2"',
            lastModified: null,
            finalUrl: 'https://example.com/config.json',
        });

        const fetcher404 = createStubbedFetcher({
            httpsRequest: (_opts, cb) => {
                const req = new MockClientRequest();
                queueMicrotask(() => {
                    const res = new MockIncomingMessage(404);
                    cb(res as unknown as IncomingMessage);
                    res.end('<html><body>Secret stack trace</body></html>');
                });
                return req as unknown as ClientRequest;
            },
        });

        const res404 = await fetcher404.fetch('https://example.com/missing.json');
        assert.equal(res404.ok, false);
        if (!res404.ok) {
            assert.equal(res404.code, 'HTTP_ERROR');
            assert.equal(res404.httpStatus, 404);
            assert.equal(res404.message, 'Remote server responded with HTTP 404');
        }
    });

    it('handles valid gzip/deflate/br decompression, caps Last-Modified at 128 chars, supports >512-char Location redirects, and strips cross-origin conditionals', async () => {
        const payload = JSON.stringify({ outbounds: [{ tag: 'direct', protocol: 'freedom' }] });

        for (const [encoding, compressed] of [
            ['gzip', zlib.gzipSync(Buffer.from(payload))],
            ['deflate', zlib.deflateSync(Buffer.from(payload))],
            ['br', zlib.brotliCompressSync(Buffer.from(payload))],
        ] as const) {
            const fetcher = createStubbedFetcher({
                httpsRequest: (_opts, cb) => {
                    const req = new MockClientRequest();
                    queueMicrotask(() => {
                        const res = new MockIncomingMessage(200, {
                            'content-encoding': encoding,
                            'last-modified': 'X'.repeat(200),
                        });
                        cb(res as unknown as IncomingMessage);
                        res.end(compressed);
                    });
                    return req as unknown as ClientRequest;
                },
            });
            const res = await fetcher.fetch('https://example.com/compressed.json');
            assert.equal(res.ok, true, `Expected ${encoding} decompression to succeed`);
            if (res.ok && res.status === 200) {
                assert.equal(res.bodyText, payload);
                assert.equal(res.lastModified?.length, 128);
            }
        }

        // Cross-origin redirect > 512 chars strips If-None-Match / If-Modified-Since
        const longSignedPath = `/signed?token=${'a'.repeat(600)}`;
        const seenHeadersPerHop: Array<Record<string, unknown>> = [];
        let hop = 0;
        const redirectFetcher = createStubbedFetcher({
            httpsRequest: (opts, cb) => {
                seenHeadersPerHop.push((opts.headers ?? {}) as Record<string, unknown>);
                const req = new MockClientRequest();
                queueMicrotask(() => {
                    hop += 1;
                    if (hop === 1) {
                        const res = new MockIncomingMessage(302, {
                            location: `https://cdn.other.example.com${longSignedPath}`,
                        });
                        cb(res as unknown as IncomingMessage);
                    } else {
                        const res = new MockIncomingMessage(200);
                        cb(res as unknown as IncomingMessage);
                        res.end(payload);
                    }
                });
                return req as unknown as ClientRequest;
            },
        });

        const redirectRes = await redirectFetcher.fetch('https://example.com/start.json', {
            etag: '"v1"',
            lastModified: 'Wed, 01 Jan 2025 00:00:00 GMT',
        });
        assert.equal(redirectRes.ok, true);
        assert.equal(seenHeadersPerHop[0]['If-None-Match'], '"v1"');
        assert.equal(seenHeadersPerHop[1]['If-None-Match'], undefined);
        assert.equal(seenHeadersPerHop[1]['If-Modified-Since'], undefined);

        // TLS_ERROR & DNS_ERROR classifications
        const tlsFetcher = createStubbedFetcher({
            httpsRequest: () => {
                const req = new MockClientRequest();
                queueMicrotask(() => {
                    req.emit(
                        'error',
                        Object.assign(new Error('self signed'), {
                            code: 'DEPTH_ZERO_SELF_SIGNED_CERT',
                        }),
                    );
                });
                return req as unknown as ClientRequest;
            },
        });
        const tlsRes = await tlsFetcher.fetch('https://example.com/a.json');
        assert.equal(tlsRes.ok, false);
        if (!tlsRes.ok) assert.equal(tlsRes.code, 'TLS_ERROR');

        const dnsFetcher = createStubbedFetcher({
            dnsLookup: async () => [],
        });
        const dnsRes = await dnsFetcher.fetch('https://nonexistent.example.com/a.json');
        assert.equal(dnsRes.ok, false);
        if (!dnsRes.ok) assert.equal(dnsRes.code, 'DNS_ERROR');
    });
});
