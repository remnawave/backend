import { isIP } from 'node:net';

import { Injectable, Logger } from '@nestjs/common';

import { SubscriptionTemplateService } from '@modules/subscription-template/subscription-template.service';

import { ResolvedProxyConfig } from '../resolve-proxy/interfaces';

type SurgeParams = Record<string, string | boolean>;

const PROXIES_MARKER = '#!remnawave-proxies';
const PROXY_NAMES_MARKER = '#!remnawave-proxy-names';
const UNSUPPORTED_TRANSPORTS = new Set(['kcp']);

// Xray xhttp `extra` keys and the Surge parameters they map to.
// https://manual.nssurge.com/policies/vless.html
const XHTTP_EXTRA_PARAMS: [string, string][] = [
    ['noGRPCHeader', 'xhttp-no-grpc-header'],
    ['xPaddingBytes', 'xhttp-padding-bytes'],
    ['xPaddingObfsMode', 'xhttp-padding-obfs'],
    ['xPaddingKey', 'xhttp-padding-key'],
    ['xPaddingHeader', 'xhttp-padding-header'],
    ['xPaddingPlacement', 'xhttp-padding-placement'],
    ['xPaddingMethod', 'xhttp-padding-method'],
    ['uplinkHTTPMethod', 'xhttp-uplink-method'],
    ['sessionIDPlacement', 'xhttp-session-placement'],
    ['sessionIDKey', 'xhttp-session-key'],
    ['sessionIDTable', 'xhttp-session-table'],
    ['sessionIDLength', 'xhttp-session-length'],
    ['seqPlacement', 'xhttp-seq-placement'],
    ['seqKey', 'xhttp-seq-key'],
    ['uplinkDataPlacement', 'xhttp-uplink-data-placement'],
    ['uplinkDataKey', 'xhttp-uplink-data-key'],
    ['uplinkChunkSize', 'xhttp-uplink-chunk-size'],
    ['scMaxEachPostBytes', 'xhttp-max-each-post-bytes'],
    ['scMinPostsIntervalMs', 'xhttp-min-posts-interval'],
];

const XHTTP_XMUX_PARAMS: [string, string][] = [
    ['maxConcurrency', 'xhttp-xmux-max-concurrency'],
    ['maxConnections', 'xhttp-xmux-max-connections'],
    ['cMaxReuseTimes', 'xhttp-xmux-max-reuse-times'],
    ['hMaxRequestTimes', 'xhttp-xmux-max-request-times'],
    ['hMaxReusableSecs', 'xhttp-xmux-max-reusable-secs'],
    ['hKeepAlivePeriod', 'xhttp-xmux-keep-alive'],
];

@Injectable()
export class SurgeGeneratorService {
    private readonly logger = new Logger(SurgeGeneratorService.name);

    constructor(private readonly subscriptionTemplateService: SubscriptionTemplateService) {}

    public async generateConfig(
        hosts: ResolvedProxyConfig[],
        overrideTemplateName?: string,
    ): Promise<string> {
        try {
            const template = await this.subscriptionTemplateService.getCachedTemplateByType(
                'SURGE',
                overrideTemplateName,
            );

            if (typeof template !== 'string') {
                throw new Error('Surge template must be stored as plain text');
            }

            const proxyLines: string[] = [];
            const proxyNames: string[] = [];
            const alwaysRealIpDomains = new Set<string>();

            for (const host of hosts) {
                if (host.metadata.excludeFromSubscriptionTypes.includes('SURGE')) continue;
                if (host.metadata.isHidden) continue;
                if (UNSUPPORTED_TRANSPORTS.has(host.transport)) continue;

                const proxyLine = this.buildProxyLine(host);
                if (!proxyLine) continue;

                proxyLines.push(proxyLine);
                proxyNames.push(host.finalRemark);

                const realIpDomain = this.getAlwaysRealIpDomain(host.address);
                if (realIpDomain) {
                    alwaysRealIpDomains.add(realIpDomain);
                }
            }

            return this.renderTemplate(template, proxyLines, proxyNames, [...alwaysRealIpDomains]);
        } catch (error) {
            this.logger.error('Error generating Surge config:', error);
            return '';
        }
    }

    private buildProxyLine(host: ResolvedProxyConfig): string | null {
        switch (host.protocol) {
            case 'vless':
                return this.buildVlessProxy(host);
            case 'trojan':
                return this.buildTrojanProxy(host);
            case 'shadowsocks':
                return this.buildShadowsocksProxy(host);
            case 'hysteria':
                return this.buildHysteriaProxy(host);
            default:
                return null;
        }
    }

    /**
     * Surge 6 has a native `vless` policy (Surge iOS 6.0+, Surge Mac 6.12+).
     * Combinations Surge cannot connect with are skipped instead of emitted.
     * https://manual.nssurge.com/policies/vless.html
     */
    private buildVlessProxy(
        host: Extract<ResolvedProxyConfig, { protocol: 'vless' }>,
    ): string | null {
        const { flow, encryption, id } = host.protocolOptions;
        const hasEncryption = !!encryption && encryption !== 'none';

        if (flow) {
            // Vision needs TLS 1.3 (TLS or REALITY) on RAW, or VLESS Encryption underneath.
            // It is never available over gRPC.
            if (host.transport === 'grpc') return null;
            if (!hasEncryption && (host.transport !== 'tcp' || host.security === 'none')) {
                return null;
            }
        }

        const params: SurgeParams = { username: id };

        if (flow) {
            params.flow = flow;
        }

        if (hasEncryption) {
            params.encryption = encryption;
        }

        if (!this.applyVlessTransport(host, params)) {
            return null;
        }

        if (host.security === 'reality') {
            // Surge supports REALITY on RAW, gRPC and XHTTP only.
            if (host.transport === 'ws' || host.transport === 'httpupgrade') return null;

            params.sni = host.securityOptions.serverName;
            params['reality-public-key'] = host.securityOptions.publicKey;

            if (host.securityOptions.shortId) {
                params['reality-short-id'] = host.securityOptions.shortId;
            }

            if (host.securityOptions.mldsa65Verify) {
                params['reality-mldsa65-verify'] = host.securityOptions.mldsa65Verify;
            }
        } else if (host.security === 'tls') {
            // TLS is off by default for Surge's vless policy.
            params.tls = true;
            this.applyTlsParams(host, params);

            // Surge picks the XHTTP HTTP version from the ALPN.
            if (host.transport === 'xhttp' && host.securityOptions.alpn) {
                params.alpn = host.securityOptions.alpn;
            }
        } else if (host.transport === 'grpc') {
            // gRPC requires TLS or REALITY in Surge.
            return null;
        }

        return this.formatProxyLine(host.finalRemark, 'vless', host.address, host.port, params);
    }

    private applyVlessTransport(
        host: Extract<ResolvedProxyConfig, { protocol: 'vless' }>,
        params: SurgeParams,
    ): boolean {
        switch (host.transport) {
            case 'tcp':
                // HTTP header obfuscation on RAW is not supported by Surge.
                return host.transportOptions.header?.type !== 'http';
            case 'ws':
            case 'httpupgrade':
                this.applyWebSocketParams(host, params);
                return true;
            case 'grpc': {
                const { serviceName, multiMode, authority } = host.transportOptions;

                params.grpc = true;

                if (serviceName) {
                    params['grpc-service-name'] = serviceName;
                }

                if (multiMode) {
                    params['grpc-mode'] = 'multi';
                }

                if (authority) {
                    params['grpc-authority'] = authority;
                }

                return true;
            }
            case 'xhttp':
                return this.applyXhttpParams(host.transportOptions, params);
            default:
                return false;
        }
    }

    private applyXhttpParams(
        options: Extract<ResolvedProxyConfig, { transport: 'xhttp' }>['transportOptions'],
        params: SurgeParams,
    ): boolean {
        const extra = options.extra ?? {};

        // Separate upload and download servers are not supported by Surge.
        if (extra.downloadSettings) {
            return false;
        }

        params.xhttp = true;

        if (options.path) {
            params['xhttp-path'] = options.path;
        }

        if (options.host) {
            params['xhttp-host'] = options.host;
        }

        if (options.mode && options.mode !== 'auto') {
            params['xhttp-mode'] = options.mode;
        }

        if (this.isStringRecord(extra.headers)) {
            const headers = this.formatHeaders(extra.headers);
            if (headers) {
                params['xhttp-headers'] = headers;
            }
        }

        this.applyMappedParams(extra, XHTTP_EXTRA_PARAMS, params);

        if (extra.xmux && typeof extra.xmux === 'object') {
            this.applyMappedParams(
                extra.xmux as Record<string, unknown>,
                XHTTP_XMUX_PARAMS,
                params,
            );
        }

        return true;
    }

    private applyMappedParams(
        source: Record<string, unknown>,
        fieldMap: [string, string][],
        params: SurgeParams,
    ): void {
        for (const [sourceKey, surgeKey] of fieldMap) {
            const value = this.formatRangeOrScalar(source[sourceKey]);
            if (value !== null) {
                params[surgeKey] = value;
            }
        }
    }

    // Xray accepts numbers, "a-b" strings and { from, to } objects for ranges.
    private formatRangeOrScalar(value: unknown): string | boolean | null {
        if (typeof value === 'boolean') return value;
        if (typeof value === 'number') return String(value);
        if (typeof value === 'string' && value !== '') return value;

        if (value && typeof value === 'object') {
            const { from, to } = value as { from?: unknown; to?: unknown };
            if (typeof from === 'number' && typeof to === 'number') {
                return from === to ? String(from) : `${from}-${to}`;
            }
        }

        return null;
    }

    private buildTrojanProxy(
        host: Extract<ResolvedProxyConfig, { protocol: 'trojan' }>,
    ): string | null {
        const params: SurgeParams = {
            password: host.protocolOptions.password,
            'udp-relay': true,
        };

        if (host.transport === 'ws' || host.transport === 'httpupgrade') {
            this.applyWebSocketParams(host, params);
        } else if (host.transport !== 'tcp') {
            return null;
        }

        if (host.security === 'reality') {
            return null;
        }

        this.applyTlsParams(host, params);

        return this.formatProxyLine(host.finalRemark, 'trojan', host.address, host.port, params);
    }

    /**
     * WebSocket, or HTTPUpgrade via `ws-http-upgrade=true` (Surge iOS 6.0+, Surge Mac 6.12+).
     */
    private applyWebSocketParams(
        host: Extract<ResolvedProxyConfig, { transport: 'ws' | 'httpupgrade' }>,
        params: SurgeParams,
    ): void {
        const { path, host: wsHost, headers } = host.transportOptions;

        params.ws = true;

        if (host.transport === 'httpupgrade') {
            params['ws-http-upgrade'] = true;
        }

        if (path) {
            params['ws-path'] = this.stripEarlyData(path);
        }

        const allHeaders: Record<string, string> = { ...headers };
        if (wsHost) {
            allHeaders.Host = wsHost;
        }

        const formattedHeaders = this.formatHeaders(allHeaders);
        if (formattedHeaders) {
            params['ws-headers'] = formattedHeaders;
        }
    }

    // Surge header lists are `Name:Value` pairs separated by `|`.
    private formatHeaders(headers: Record<string, string>): string | null {
        const pairs = Object.entries(headers)
            .filter(([name, value]) => name && typeof value === 'string' && value !== '')
            .map(([name, value]) => `${name}:${value}`);

        return pairs.length > 0 ? pairs.join('|') : null;
    }

    private isStringRecord(value: unknown): value is Record<string, string> {
        return (
            !!value &&
            typeof value === 'object' &&
            !Array.isArray(value) &&
            Object.values(value).every((entry) => typeof entry === 'string')
        );
    }

    private buildShadowsocksProxy(
        host: Extract<ResolvedProxyConfig, { protocol: 'shadowsocks' }>,
    ): string | null {
        if (host.transport !== 'tcp' || host.security !== 'none') {
            return null;
        }

        return this.formatProxyLine(host.finalRemark, 'ss', host.address, host.port, {
            'encrypt-method': host.protocolOptions.method,
            password: host.protocolOptions.password,
            'udp-relay': true,
        });
    }

    private buildHysteriaProxy(
        host: Extract<ResolvedProxyConfig, { protocol: 'hysteria' }>,
    ): string | null {
        if (host.transport !== 'hysteria') {
            return null;
        }

        const params: SurgeParams = {
            password: host.transportOptions.auth,
        };

        this.applyTlsParams(host, params);

        return this.formatProxyLine(host.finalRemark, 'hysteria2', host.address, host.port, params);
    }

    private applyTlsParams(host: ResolvedProxyConfig, params: SurgeParams): void {
        if (host.security !== 'tls') {
            return;
        }

        const { serverName, pinnedPeerCertSha256, verifyPeerCertByName } = host.securityOptions;

        if (serverName) {
            params.sni = serverName;
        }

        if (pinnedPeerCertSha256) {
            // Surge pins one certificate by its SHA-256. Anything else falls back to
            // skipping verification, like the other generators do.
            const fingerprint = pinnedPeerCertSha256.replace(/:/g, '').trim();

            if (/^[0-9a-f]{64}$/i.test(fingerprint)) {
                params['server-cert-fingerprint-sha256'] = fingerprint.toLowerCase();
            } else {
                params['skip-cert-verify'] = true;
            }
        }

        if (verifyPeerCertByName) {
            params['server-cert-verify-name'] = verifyPeerCertByName;
        }
    }

    private stripEarlyData(path: string): string {
        if (!path.includes('?ed=')) {
            return path;
        }

        return path.split('?ed=')[0];
    }

    private formatProxyLine(
        name: string,
        type: string,
        address: string,
        port: number,
        params: SurgeParams,
    ): string {
        const serializedParams = Object.entries(params).map(
            ([key, value]) => `${key}=${this.formatValue(value)}`,
        );

        return `${name} = ${type}, ${address}, ${port}, ${serializedParams.join(', ')}`;
    }

    private formatValue(value: string | boolean): string {
        if (typeof value === 'boolean') {
            return value ? 'true' : 'false';
        }

        if (value.includes(',') || value.includes(';')) {
            return `"${value.replace(/"/g, '\\"')}"`;
        }

        return value;
    }

    private renderTemplate(
        template: string,
        proxyLines: string[],
        proxyNames: string[],
        alwaysRealIpDomains: string[],
    ): string {
        const proxyText = proxyLines.join('\n');
        const groupText = proxyNames.length > 0 ? `${proxyNames.join(', ')}, DIRECT` : 'DIRECT';

        let rendered = template.includes(PROXIES_MARKER)
            ? template.split(PROXIES_MARKER).join(proxyText)
            : this.insertIntoProxySection(template, proxyText);

        rendered = rendered.split(PROXY_NAMES_MARKER).join(groupText);
        rendered = this.applyAlwaysRealIp(rendered, alwaysRealIpDomains);

        return `${rendered.trimEnd()}\n`;
    }

    private getAlwaysRealIpDomain(address: string): string | null {
        const host = address.trim().replace(/^\[(.*)]$/, '$1');

        if (!host || isIP(host)) {
            return null;
        }

        return host;
    }

    private applyAlwaysRealIp(config: string, domains: string[]): string {
        if (domains.length === 0) {
            return config;
        }

        const uniqueDomains = [...new Set(domains)];
        const alwaysRealIpPattern = /^always-real-ip\s*=\s*(.*)$/im;

        if (alwaysRealIpPattern.test(config)) {
            return config.replace(alwaysRealIpPattern, (_line, existing: string) => {
                const entries = existing
                    .split(',')
                    .map((entry) => entry.trim())
                    .filter(Boolean);

                for (const domain of uniqueDomains) {
                    if (!entries.includes(domain)) {
                        entries.push(domain);
                    }
                }

                return `always-real-ip = ${entries.join(', ')}`;
            });
        }

        const alwaysRealIpLine = `always-real-ip = ${uniqueDomains.join(', ')}\n`;
        const generalSectionPattern = /\[General]\s*\n/i;

        if (generalSectionPattern.test(config)) {
            return config.replace(generalSectionPattern, (match) => `${match}${alwaysRealIpLine}`);
        }

        return `[General]\n${alwaysRealIpLine}\n${config}`;
    }

    private insertIntoProxySection(template: string, proxyText: string): string {
        if (!proxyText) {
            return template;
        }

        const proxySection = /\[Proxy\]\s*\n/i;
        if (proxySection.test(template)) {
            return template.replace(proxySection, (match) => `${match}${proxyText}\n`);
        }

        return `${template.trimEnd()}\n\n[Proxy]\n${proxyText}\n`;
    }
}
