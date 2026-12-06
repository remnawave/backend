import { dump } from 'js-yaml';
import _ from 'lodash';

import { Injectable, Logger } from '@nestjs/common';

import { isNonEmptyObject, parseIntRangeUtil } from '@common/utils';
import { FINGERPRINTS } from '@libs/contracts/constants';

import { SubscriptionTemplateService } from '@modules/subscription-template/subscription-template.service';

import { applyHostMapper, IHostMapperContext } from '../host-mapper';
import { ResolvedProxyConfig } from '../resolve-proxy/interfaces';

interface MihomoProxyEntry {
    node: ProxyNode;
    tags: string[];
}

interface NetworkConfig {
    'early-data-header-name'?: string;
    'grpc-service-name'?: string;
    headers?: Record<string, string>;
    Host?: string;
    host?: string[];
    'max-early-data'?: number;
    path?: string | string[];
    smux?: { [key: string]: unknown; enabled: boolean };
    'v2ray-http-upgrade'?: boolean;
    'v2ray-http-upgrade-fast-open'?: boolean;
    'public-key'?: string;
    'short-id'?: string;
}

interface Hysteria2FinalMask {
    quicParams?: {
        brutalUp?: string | number;
        brutalDown?: string | number;
        udpHop?: {
            ports?: string | number;
            interval?: string | number;
        };
        bbrProfile?: string;
        congestion?: string;
    };
}

interface Hysteria2Mask {
    type: 'salamander';
    settings: {
        packetSize?: string | number;
        password: string;
    };
}

interface Hysteria2PacketSizeFields {
    'obfs-max-packet-size': number;
    'obfs-min-packet-size': number;
}

type Hysteria2ObfsFields =
    | ({ obfs: 'gecko'; 'obfs-password': string } & Partial<Hysteria2PacketSizeFields>)
    | { obfs: 'salamander'; 'obfs-password': string };

interface ProxyNode {
    [key: string]: unknown;
    alpn?: string[];
    alterId?: number;
    cipher?: string;
    name: string;
    network?: string;
    password?: string;
    port: number;
    server: string;
    servername?: string;
    'skip-cert-verify'?: boolean;
    'packet-encoding'?: string;
    'ip-version'?: string;
    sni?: string;
    tls?: boolean;
    type: string;
    udp: boolean;
    uuid?: string;
    serverDescription?: string;
}

const UNSUPPORTED_TRANSPORTS = new Set(['kcp']);
const UNSUPPORTED_PROTOCOLS = new Set(['masque']);

const XHTTP_FIELD_MAP: [string, string, boolean?][] = [
    ['noGRPCHeader', 'no-grpc-header'],
    ['xPaddingBytes', 'x-padding-bytes', true],
    ['xPaddingObfsMode', 'x-padding-obfs-mode'],
    ['xPaddingKey', 'x-padding-key'],
    ['xPaddingHeader', 'x-padding-header'],
    ['xPaddingPlacement', 'x-padding-placement'],
    ['xPaddingMethod', 'x-padding-method'],
    ['uplinkHTTPMethod', 'uplink-http-method'],
    ['sessionIDPlacement', 'session-placement'],
    ['sessionIDKey', 'session-key'],
    ['sessionIDTable', 'session-table'],
    ['sessionIDLength', 'session-length', true],
    ['seqPlacement', 'seq-placement'],
    ['seqKey', 'seq-key'],
    ['uplinkDataPlacement', 'uplink-data-placement'],
    ['uplinkDataKey', 'uplink-data-key'],
    ['uplinkChunkSize', 'uplink-chunk-size'],
    ['scMaxEachPostBytes', 'sc-max-each-post-bytes'],
    ['scMinPostsIntervalMs', 'sc-min-posts-interval-ms'],
    ['scStreamUpServerSecs', 'sc-stream-up-server-secs', true],
];

const XMUX_FIELD_MAP: [string, string, boolean?][] = [
    ['maxConnections', 'max-connections', true],
    ['maxConcurrency', 'max-concurrency', true],
    ['cMaxReuseTimes', 'c-max-reuse-times', true],
    ['hMaxRequestTimes', 'h-max-request-times', true],
    ['hMaxReusableSecs', 'h-max-reusable-secs', true],
    ['hKeepAlivePeriod', 'h-keep-alive-period'],
];

interface RemnawaveRootConfig {
    includeHiddenHosts?: boolean;
}

@Injectable()
export class MihomoGeneratorService {
    private readonly logger = new Logger(MihomoGeneratorService.name);

    constructor(private readonly subscriptionTemplateService: SubscriptionTemplateService) {}

    public async generateConfig(
        hosts: ResolvedProxyConfig[],
        mapperContext: IHostMapperContext,
        isStash = false,
        isExtendedClient = false,
        overrideTemplateName?: string,
    ): Promise<string> {
        try {
            const templateType = isStash ? 'STASH' : 'MIHOMO';

            const yamlConfigDb = await this.subscriptionTemplateService.getCachedTemplateByType(
                templateType,
                overrideTemplateName,
            );

            const yamlConfig = yamlConfigDb as Record<string, unknown>;
            const includeHidden =
                (yamlConfig.remnawave as RemnawaveRootConfig | undefined)?.includeHiddenHosts ??
                false;

            const entries: MihomoProxyEntry[] = [];

            for (const host of hosts) {
                if (!includeHidden && host.metadata.isHidden) continue;
                if (host.metadata.excludeFromSubscriptionTypes.includes(templateType)) continue;

                if (
                    UNSUPPORTED_TRANSPORTS.has(host.transport) &&
                    (isStash || !this.hasMihomoMapper(host))
                ) {
                    continue;
                }
                if (
                    UNSUPPORTED_PROTOCOLS.has(host.protocol) &&
                    (isStash || !this.hasMihomoMapperForRule(host, mapperContext))
                ) {
                    continue;
                }
                if (isStash && host.transport === 'xhttp') continue;

                const node = this.buildProxyNode(host, isExtendedClient, mapperContext);
                if (!node) continue;

                entries.push({ node, tags: host.metadata.tags });
            }

            return await this.renderConfig(entries, yamlConfig);
        } catch (error) {
            this.logger.error('Error generating clash config:', error);
            return '';
        }
    }

    private hasMihomoMapper(host: ResolvedProxyConfig): boolean {
        return (host.clientOverrides.mapper.mihomo?.length ?? 0) > 0;
    }

    // Mihomo reads `type: masque` as Cloudflare WARP and refuses the whole profile without its
    // keys, so the node goes only to the response rules its Mihomo mapper names in `when.srrRule`.
    private hasMihomoMapperForRule(
        host: ResolvedProxyConfig,
        mapperContext: IHostMapperContext,
    ): boolean {
        const { srrRuleName } = mapperContext;
        if (!srrRuleName) return false;

        return (host.clientOverrides.mapper.mihomo ?? []).some(
            (operation) => operation.when?.srrRule?.includes(srrRuleName) ?? false,
        );
    }

    private buildProxyNode(
        host: ResolvedProxyConfig,
        isExtendedClient: boolean,
        mapperContext: IHostMapperContext,
    ): ProxyNode | null {
        const node = this.buildBaseProxyNode(host, isExtendedClient);

        if (!node) return null;

        return applyHostMapper(node, host.clientOverrides.mapper.mihomo, host, mapperContext);
    }

    private buildBaseProxyNode(
        host: ResolvedProxyConfig,
        isExtendedClient: boolean,
    ): ProxyNode | null {
        if (host.protocol === 'hysteria') {
            return this.buildHysteria2Node(host, isExtendedClient);
        }

        if (host.protocol === 'masque') {
            return this.buildMasqueNode(host, isExtendedClient);
        }

        const node: ProxyNode = {
            name: host.finalRemark,
            type: this.resolveClashType(host.protocol),
            server: host.address,
            port: host.port,
            network: this.resolveClashNetwork(host),
            udp: true,
            'ip-version': host.clientOverrides.mihomoIpVersion ?? undefined,
        };

        if (!this.applyProtocolFields(node, host)) {
            return null;
        }

        this.applySecurityFields(node, host);
        this.applyTransportOpts(node, host);

        node['client-fingerprint'] = this.resolveFingerprint(host);

        if (isNonEmptyObject(host.mux) && 'smux' in host.mux) {
            node['smux'] = host.mux['smux'];
        }

        if (isExtendedClient && host.clientOverrides.serverDescription) {
            node.serverDescription = Buffer.from(
                host.clientOverrides.serverDescription,
                'base64',
            ).toString();
        }

        return node;
    }

    private resolveClashType(protocol: string): string {
        return protocol === 'shadowsocks' ? 'ss' : protocol;
    }

    private applyProtocolFields(node: ProxyNode, host: ResolvedProxyConfig): boolean {
        switch (host.protocol) {
            case 'vless':
                node.uuid = host.protocolOptions.id;
                node['packet-encoding'] = 'xudp';

                if (host.protocolOptions.flow === 'xtls-rprx-vision') {
                    node.flow = host.protocolOptions.flow;
                }

                if (host.protocolOptions.encryption && host.protocolOptions.encryption !== 'none') {
                    node.encryption = host.protocolOptions.encryption;
                }
                return true;

            case 'trojan':
                node.password = host.protocolOptions.password;
                return true;

            case 'shadowsocks':
                node.password = host.protocolOptions.password;
                node.cipher = host.protocolOptions.method;
                node['udp-over-tcp'] = host.protocolOptions.uot;
                node['udp-over-tcp-version'] = host.protocolOptions.uotVersion;
                return true;

            default:
                return false;
        }
    }

    private applySecurityFields(node: ProxyNode, host: ResolvedProxyConfig): void {
        switch (host.security) {
            case 'tls': {
                const opts = host.securityOptions;
                node.tls = true;

                if (node.type === 'trojan') {
                    node.sni = opts.serverName ?? '';
                } else {
                    node.servername = opts.serverName ?? '';
                }

                if (opts.alpn) {
                    node.alpn = opts.alpn.split(',');
                }

                // allowInsecure
                if (opts.pinnedPeerCertSha256 && node.type !== 'ss') {
                    node['skip-cert-verify'] = true;
                }
                break;
            }
            case 'reality': {
                const opts = host.securityOptions;
                node.tls = true;

                if (node.type === 'trojan') {
                    node.sni = opts.serverName;
                } else {
                    node.servername = opts.serverName;
                }

                if (opts.publicKey) {
                    const realityOpts: Record<string, unknown> = {
                        'public-key': opts.publicKey,
                        'short-id': opts.shortId,
                    };

                    if (host.clientOverrides.mihomoX25519) {
                        realityOpts['support-x25519mlkem768'] = true;
                    }

                    node['reality-opts'] = realityOpts;
                }
                break;
            }
            case 'none':
                break;
        }
    }

    private resolveFingerprint(host: ResolvedProxyConfig): string {
        const raw = host.securityOptions?.fingerprint?.toLowerCase();
        if (!raw) {
            return 'chrome';
        }

        return FINGERPRINTS.find((fp) => raw.includes(fp)) ?? 'chrome';
    }

    private resolveClashNetwork(host: ResolvedProxyConfig): string {
        if (host.transport === 'tcp' && host.transportOptions.header?.type === 'http') {
            return 'http';
        }

        if (host.transport === 'httpupgrade') {
            return 'ws';
        }
        return host.transport;
    }

    private applyTransportOpts(node: ProxyNode, host: ResolvedProxyConfig): void {
        let netOpts: NetworkConfig = {};

        switch (host.transport) {
            case 'ws':
                netOpts = this.buildWsOpts(
                    host.transportOptions.path,
                    host.transportOptions.host,
                    host.transportOptions.headers,
                );
                break;

            case 'httpupgrade':
                netOpts = this.buildWsOpts(
                    host.transportOptions.path,
                    host.transportOptions.host,
                    host.transportOptions.headers,
                    true,
                );
                break;

            case 'tcp':
                netOpts = this.buildTcpOpts();
                break;

            case 'grpc':
                netOpts = this.buildGrpcOpts(host.transportOptions.serviceName);
                break;

            case 'xhttp':
                netOpts = this.buildXhttpOpts(
                    host.transportOptions,
                    host.clientOverrides.mihomoX25519,
                );
                break;

            default:
                return;
        }

        if (Object.keys(netOpts).length > 0) {
            node[`${node.network}-opts`] = netOpts;
        }
    }

    private buildWsOpts(
        rawPath: string | null,
        host: string | null,
        headers: Record<string, string> | null,
        isHttpUpgrade = false,
    ): NetworkConfig {
        const config: NetworkConfig = {};

        let path = rawPath ?? '';
        let maxEarlyData: number | undefined;
        let earlyDataHeaderName = '';

        if (path.includes('?ed=')) {
            const [pathPart, edPart] = path.split('?ed=');
            path = pathPart;
            const parsed = parseInt(edPart.split('/')[0]);
            maxEarlyData = isNaN(parsed) ? undefined : parsed;
            earlyDataHeaderName = 'Sec-WebSocket-Protocol';
        }

        if (path) {
            config.path = path;
        }

        config.headers = host ? { Host: host } : {};

        if (headers !== null) {
            config.headers = {
                ...config.headers,
                ...headers,
            };
        }

        if (maxEarlyData !== undefined) {
            config['max-early-data'] = maxEarlyData;
        }

        if (earlyDataHeaderName) {
            config['early-data-header-name'] = earlyDataHeaderName;
        }

        if (isHttpUpgrade) {
            config['v2ray-http-upgrade'] = true;
            config['v2ray-http-upgrade-fast-open'] = true;
        }

        return config;
    }

    private buildTcpOpts(): NetworkConfig {
        return {};
    }

    private buildGrpcOpts(serviceName: string | null): NetworkConfig {
        return {
            'grpc-service-name': serviceName ?? '',
        };
    }

    private buildXhttpOpts(
        transportOptions: {
            path: string | null;
            host: string | null;
            mode: string;
            extra: Record<string, unknown> | null;
        },
        mihomoX25519?: boolean,
    ): Record<string, unknown> {
        const config: Record<string, unknown> = {};

        if (transportOptions.path) {
            config.path = transportOptions.path;
        }

        if (transportOptions.host) {
            config.host = transportOptions.host;
        }

        if (transportOptions.mode) {
            config.mode = transportOptions.mode;
        }

        const extra = transportOptions.extra;
        if (!extra) return config;

        if (extra.headers) {
            config.headers = extra.headers;
        }

        this.applyFieldMap(extra, config, XHTTP_FIELD_MAP);

        if (extra.xmux && typeof extra.xmux === 'object') {
            config['reuse-settings'] = this.buildXhttpReuseSettings(
                extra.xmux as Record<string, unknown>,
            );
        }

        if (extra.downloadSettings && typeof extra.downloadSettings === 'object') {
            config['download-settings'] = this.buildXhttpDownloadSettings(
                extra.downloadSettings as Record<string, unknown>,
                mihomoX25519,
            );
        }

        return config;
    }

    private buildXhttpReuseSettings(xmux: Record<string, unknown>): Record<string, unknown> {
        const settings: Record<string, unknown> = {};
        this.applyFieldMap(xmux, settings, XMUX_FIELD_MAP);
        return settings;
    }

    private buildXhttpDownloadSettings(
        ds: Record<string, unknown>,
        mihomoX25519?: boolean,
    ): Record<string, unknown> {
        const settings: Record<string, unknown> = {};

        if (ds.address) {
            settings.server = ds.address;
        }
        if (ds.port) {
            settings.port = ds.port;
        }

        if (ds.security === 'tls' || ds.security === 'reality') {
            settings.tls = true;

            const tlsSettings = ds.tlsSettings as Record<string, unknown> | undefined;
            if (tlsSettings) {
                if (tlsSettings.serverName) {
                    settings.servername = tlsSettings.serverName;
                }
                if (tlsSettings.fingerprint) {
                    settings['client-fingerprint'] = tlsSettings.fingerprint;
                }
                if (tlsSettings.alpn) {
                    settings.alpn = tlsSettings.alpn;
                }
                if (tlsSettings.allowInsecure) {
                    settings['skip-cert-verify'] = true;
                }
            }

            const realitySettings = ds.realitySettings as Record<string, unknown> | undefined;
            if (ds.security === 'reality' && realitySettings) {
                const realityOpts: Record<string, unknown> = {};
                if (realitySettings.publicKey) {
                    realityOpts['public-key'] = realitySettings.publicKey;
                }
                if (realitySettings.shortId) {
                    realityOpts['short-id'] = realitySettings.shortId;
                }
                if (mihomoX25519) {
                    realityOpts['support-x25519mlkem768'] = true;
                }
                if (Object.keys(realityOpts).length > 0) {
                    settings['reality-opts'] = realityOpts;
                }
            }
        }

        const xhttpSettings = ds.xhttpSettings as Record<string, unknown> | undefined;
        if (xhttpSettings) {
            if (xhttpSettings.path) {
                settings.path = xhttpSettings.path;
            }
            if (xhttpSettings.host) {
                settings.host = xhttpSettings.host;
            }
            if (xhttpSettings.headers) {
                settings.headers = xhttpSettings.headers;
            }

            const extra = xhttpSettings.extra;
            if (extra && typeof extra === 'object') {
                const xmux = (extra as Record<string, unknown>).xmux;
                if (xmux && typeof xmux === 'object') {
                    settings['reuse-settings'] = this.buildXhttpReuseSettings(
                        xmux as Record<string, unknown>,
                    );
                }
            }
        }

        return settings;
    }

    private async renderConfig(
        entries: MihomoProxyEntry[],
        yamlConfig: Record<string, unknown>,
    ): Promise<string> {
        try {
            const { remnawave: _remnawave, ...templateConfig } = yamlConfig;

            const sourceGroups = Array.isArray(templateConfig['proxy-groups'])
                ? (templateConfig['proxy-groups'] as Record<string, unknown>[])
                : [];

            const finalConfig: Record<string, unknown> = {
                ...templateConfig,
                proxies: [
                    ...(Array.isArray(yamlConfig.proxies)
                        ? (yamlConfig.proxies as ProxyNode[])
                        : []),
                    ...entries.map((entry) => entry.node),
                ],
                'proxy-groups': sourceGroups.map((group) => {
                    const remnawaveCustom = group.remnawave as Record<string, unknown> | undefined;
                    const { remnawave: _remnawave, ...restGroup } = group;
                    const cleanGroup = remnawaveCustom ? restGroup : group;

                    const remarks = this.resolveGroupRemarks(remnawaveCustom, entries);

                    return {
                        ...cleanGroup,
                        proxies: [
                            ...(Array.isArray(cleanGroup.proxies)
                                ? (cleanGroup.proxies as string[])
                                : []),
                            ...remarks,
                        ],
                    };
                }),
            };

            const providers = this.buildProxyProviders(yamlConfig, entries);
            if (providers) {
                finalConfig['proxy-providers'] = providers;
            }

            return dump(finalConfig);
        } catch (error) {
            this.logger.error(`Error rendering yaml config: ${error}`);
            return '';
        }
    }

    private resolveGroupRemarks(
        remnawaveCustom: Record<string, unknown> | undefined,
        entries: MihomoProxyEntry[],
    ): string[] {
        if (!remnawaveCustom) {
            return entries.map((entry) => entry.node.name);
        }

        if (remnawaveCustom['include-proxies'] === false) {
            return [];
        }

        const proxyRemarks = this.filterByTags(entries, remnawaveCustom).map(
            (entry) => entry.node.name,
        );

        if (remnawaveCustom['select-random-proxy'] === true) {
            const random = proxyRemarks[Math.floor(Math.random() * proxyRemarks.length)];
            return random ? [random] : [];
        }

        if (remnawaveCustom['shuffle-proxies-order'] === true) {
            return _.shuffle(proxyRemarks);
        }

        return proxyRemarks;
    }

    private filterByTags(
        entries: MihomoProxyEntry[],
        remnawaveCustom: Record<string, unknown>,
    ): MihomoProxyEntry[] {
        const includeTags = this.parseTags(remnawaveCustom['include-tags']);
        const excludeTags = this.parseTags(remnawaveCustom['exclude-tags']);

        return entries.filter((entry) => {
            if (includeTags && !entry.tags.some((tag) => includeTags.has(tag))) return false;
            if (excludeTags && entry.tags.some((tag) => excludeTags.has(tag))) return false;
            return true;
        });
    }

    private parseTags(value: unknown): Set<string> | null {
        const tags = [value]
            .flat()
            .filter((tag) => tag !== undefined && tag !== null)
            .map((tag) => String(tag).trim().toUpperCase())
            .filter((tag) => tag.length > 0);

        return tags.length > 0 ? new Set(tags) : null;
    }

    private buildProxyProviders(
        yamlConfig: Record<string, unknown>,
        entries: MihomoProxyEntry[],
    ): Record<string, Record<string, unknown>> | undefined {
        const providers = yamlConfig['proxy-providers'] as
            | Record<string, Record<string, unknown>>
            | undefined;
        if (!providers) return undefined;

        return Object.fromEntries(
            Object.entries(providers).map(([providerKey, provider]) => {
                const remnawaveCustom = provider.remnawave as Record<string, unknown> | undefined;
                if (!remnawaveCustom) {
                    return [providerKey, provider];
                }

                const { remnawave: _remnawave, ...cleanProvider } = provider;

                if (remnawaveCustom['include-proxies'] === true) {
                    const payload = this.filterByTags(entries, remnawaveCustom).map(
                        (entry) => entry.node,
                    );

                    return [providerKey, { ...cleanProvider, payload }];
                }

                return [providerKey, cleanProvider];
            }),
        );
    }

    private buildHysteria2Node(
        host: ResolvedProxyConfig,
        isExtendedClient: boolean,
    ): ProxyNode | null {
        if (host.protocol !== 'hysteria' || host.transport !== 'hysteria') {
            return null;
        }

        const node: ProxyNode = {
            name: host.finalRemark,
            type: 'hysteria2',
            server: host.address,
            port: host.port,
            udp: true,
            password: host.transportOptions.auth,
            ...this.buildHysteria2QuicFields(host.streamOverrides.finalMask),
            ...this.buildHysteria2ObfsFields(host.streamOverrides.finalMask),
            ...this.buildHysteria2TlsFields(host),
        };

        if (isExtendedClient && host.clientOverrides.serverDescription) {
            node.serverDescription = Buffer.from(
                host.clientOverrides.serverDescription,
                'base64',
            ).toString();
        }

        return node;
    }

    private buildHysteria2QuicFields(
        finalMask: Record<string, unknown> | null,
    ): Record<string, unknown> {
        const { brutalUp, brutalDown, udpHop, bbrProfile } =
            (finalMask as Hysteria2FinalMask | null)?.quicParams ?? {};

        return {
            ...(brutalUp && { up: String(brutalUp) }),
            ...(brutalDown && { down: String(brutalDown) }),
            ...(udpHop?.ports && { ports: String(udpHop.ports) }),
            ...(udpHop?.interval && { 'hop-interval': String(udpHop.interval) }),
            ...(bbrProfile && { 'bbr-profile': bbrProfile }),
        };
    }

    private buildHysteria2ObfsFields(
        finalMask: Record<string, unknown> | null,
    ): Hysteria2ObfsFields | Record<string, never> {
        const mask = this.findHysteria2Mask(finalMask);

        if (!mask) return {};

        const { password, packetSize } = mask.settings;

        if (!packetSize) {
            return { obfs: 'salamander', 'obfs-password': password };
        }

        const { from, to } = parseIntRangeUtil(packetSize);

        return {
            obfs: 'gecko',
            'obfs-password': password,
            ...(from && { 'obfs-min-packet-size': from }),
            ...(to && { 'obfs-max-packet-size': to }),
        };
    }

    private buildHysteria2TlsFields(host: ResolvedProxyConfig): Record<string, unknown> {
        if (host.security !== 'tls') return {};
        const { serverName, pinnedPeerCertSha256, fingerprint, alpn } = host.securityOptions;

        return {
            ...(serverName && { sni: serverName }),
            ...(pinnedPeerCertSha256 && { 'skip-cert-verify': true }),
            ...(fingerprint && { 'client-fingerprint': fingerprint }),
            ...(alpn && { alpn: alpn.split(',') }),
        };
    }

    private buildMasqueNode(
        host: ResolvedProxyConfig,
        isExtendedClient: boolean,
    ): ProxyNode | null {
        if (host.protocol !== 'masque' || host.transport !== 'masque' || host.security !== 'tls') {
            return null;
        }

        const { serverName, alpn, pinnedPeerCertSha256 } = host.securityOptions;
        const { user, pass, host: authority, path } = host.transportOptions;

        // As in Xray: HTTP/2 when ALPN has h2 and no h3, HTTP/3 otherwise.
        const alpnList = (alpn ?? '').split(',').map((value) => value.trim());
        const isHttp2 = alpnList.includes('h2') && !alpnList.includes('h3');
        const pin = pinnedPeerCertSha256
            ?.split(',')
            .map((value) => value.trim())
            .find(Boolean);

        const node: ProxyNode = {
            name: host.finalRemark,
            type: 'masque',
            server: host.address,
            port: host.port,
            username: user,
            password: pass,
            ...(serverName && { sni: serverName }),
            ...(isHttp2 && { network: 'h2', 'client-fingerprint': this.resolveFingerprint(host) }),
            ...(pin && { fingerprint: pin }),
            ...(authority && { host: authority }),
            ...(path && { path }),
            udp: true,
        };

        if (isExtendedClient && host.clientOverrides.serverDescription) {
            node.serverDescription = Buffer.from(
                host.clientOverrides.serverDescription,
                'base64',
            ).toString();
        }

        return node;
    }

    private applyFieldMap(
        source: Record<string, unknown>,
        target: Record<string, unknown>,
        fieldMap: [string, string, boolean?][],
    ): void {
        for (const [src, dst, asString] of fieldMap) {
            if (source[src] !== undefined) {
                target[dst] = asString ? String(source[src]) : source[src];
            }
        }
    }

    private findHysteria2Mask(finalMask: Record<string, unknown> | null): Hysteria2Mask | null {
        const udp = finalMask?.udp;

        if (!Array.isArray(udp)) return null;

        return udp.find((mask): mask is Hysteria2Mask => this.isHysteria2Mask(mask)) ?? null;
    }

    private isHysteria2Mask(value: unknown): value is Hysteria2Mask {
        if (
            typeof value !== 'object' ||
            value === null ||
            !('type' in value) ||
            !('settings' in value)
        ) {
            return false;
        }

        if (value.type !== 'salamander') {
            return false;
        }

        const settings: unknown = value.settings;
        if (typeof settings !== 'object' || settings === null || !('password' in settings)) {
            return false;
        }

        if (typeof settings.password !== 'string' || settings.password.length === 0) {
            return false;
        }

        const packetSize: unknown = 'packetSize' in settings ? settings.packetSize : undefined;
        return (
            packetSize === undefined ||
            typeof packetSize === 'string' ||
            typeof packetSize === 'number'
        );
    }
}
