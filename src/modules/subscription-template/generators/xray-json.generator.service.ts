import { Injectable, Logger } from '@nestjs/common';

import {
    collectClientXraySnippetNames,
    expandClientXraySnippets,
} from '@common/helpers/xray-config/snippet-expansion';
import { isNonEmptyObject } from '@common/utils';
import type {
    TRemnawaveInjectorSelectFrom,
    TRemnawaveInjectorSelector,
} from '@libs/contracts/models';

import { ClientXraySnippetsService } from '../client-xray-snippets.service';
import { applyHostMapper, IHostMapperContext } from '../host-mapper';
import { ResolvedProxyConfig } from '../resolve-proxy/interfaces';
import { SubscriptionTemplateService } from '../subscription-template.service';
import {
    IGenerateConfigParams,
    Outbound,
    StreamSettings,
    XrayJsonConfig,
} from './interfaces/xray-json-config.interface';

type VlessConfig = Extract<ResolvedProxyConfig, { protocol: 'vless' }>;
type TrojanConfig = Extract<ResolvedProxyConfig, { protocol: 'trojan' }>;
type ShadowsocksConfig = Extract<ResolvedProxyConfig, { protocol: 'shadowsocks' }>;
type HysteriaConfig = Extract<ResolvedProxyConfig, { protocol: 'hysteria' }>;
type MasqueConfig = Extract<ResolvedProxyConfig, { protocol: 'masque' }>;

type ProtocolBuilderMap = {
    vless: (host: VlessConfig) => object;
    trojan: (host: TrojanConfig) => object;
    shadowsocks: (host: ShadowsocksConfig) => object;
    hysteria: (host: HysteriaConfig) => object;
    masque: (host: MasqueConfig) => object;
};

type WsConfig = Extract<ResolvedProxyConfig, { transport: 'ws' }>;
type HttpUpgradeConfig = Extract<ResolvedProxyConfig, { transport: 'httpupgrade' }>;
type TcpConfig = Extract<ResolvedProxyConfig, { transport: 'tcp' }>;
type XHttpConfig = Extract<ResolvedProxyConfig, { transport: 'xhttp' }>;
type GrpcConfig = Extract<ResolvedProxyConfig, { transport: 'grpc' }>;
type KcpConfig = Extract<ResolvedProxyConfig, { transport: 'kcp' }>;
type HysteriaTransportConfig = Extract<ResolvedProxyConfig, { transport: 'hysteria' }>;
type MasqueTransportConfig = Extract<ResolvedProxyConfig, { transport: 'masque' }>;

type TransportBuilderMap = {
    hysteria: (host: HysteriaTransportConfig) => Record<string, unknown>;
    masque: (host: MasqueTransportConfig) => Record<string, unknown>;
    ws: (host: WsConfig) => Record<string, unknown>;
    httpupgrade: (host: HttpUpgradeConfig) => Record<string, unknown>;
    tcp: (host: TcpConfig) => Record<string, unknown>;
    xhttp: (host: XHttpConfig) => Record<string, unknown>;
    grpc: (host: GrpcConfig) => Record<string, unknown>;
    kcp: (host: KcpConfig) => Record<string, unknown>;
};
const PROTOCOL_BUILDERS: ProtocolBuilderMap = {
    vless: (host) => ({
        address: host.address,
        port: host.port,
        id: host.protocolOptions.id,
        encryption: host.protocolOptions.encryption || 'none',
        flow: host.protocolOptions.flow,
    }),

    trojan: (host) => ({
        address: host.address,
        port: host.port,
        password: host.protocolOptions.password,
    }),
    hysteria: (host) => ({
        address: host.address,
        port: host.port,
        version: 2,
    }),
    masque: (host) => ({
        address: host.address,
        port: host.port,
    }),

    shadowsocks: (host) => ({
        address: host.address,
        port: host.port,
        password: host.protocolOptions.password,
        method: host.protocolOptions.method,
        uot: host.protocolOptions.uot,
        UoTVersion: host.protocolOptions.uotVersion,
    }),
};

const TRANSPORT_BUILDERS: TransportBuilderMap = {
    ws: (host) => ({
        path: host.transportOptions.path,
        host: host.transportOptions.host,
        headers: { ...host.transportOptions.headers },
        ...(host.transportOptions.heartbeatPeriod != null && {
            heartbeatPeriod: host.transportOptions.heartbeatPeriod,
        }),
    }),
    httpupgrade: (host) => ({
        path: host.transportOptions.path,
        host: host.transportOptions.host,
        headers: { ...host.transportOptions.headers },
    }),
    tcp: buildTcpSettings,
    xhttp: (host) => ({
        mode: host.transportOptions.mode,
        host: host.transportOptions.host,
        ...(host.transportOptions.path && { path: host.transportOptions.path }),
        ...(host.transportOptions.extra && { extra: host.transportOptions.extra }),
    }),
    grpc: (host) => ({
        serviceName: host.transportOptions.serviceName,
        authority: host.transportOptions.authority,
        multiMode: !!host.transportOptions.multiMode,
    }),
    kcp: (host) => ({
        mtu: host.transportOptions.clientMtu,
        tti: host.transportOptions.clientTti,
        congestion: host.transportOptions.congestion,
    }),
    hysteria: (host) => ({
        version: 2,
        auth: host.transportOptions.auth,
    }),
    masque: (host) => ({
        ...(host.transportOptions.host && { host: host.transportOptions.host }),
        ...(host.transportOptions.path && { path: host.transportOptions.path }),
        user: host.transportOptions.user,
        pass: host.transportOptions.pass,
    }),
};

function buildTcpSettings(host: ResolvedProxyConfig): Record<string, unknown> {
    if (host.transport !== 'tcp' || !host.transportOptions.header) return {};

    return {
        header: host.transportOptions.header,
    };
}

function buildTlsSettings(host: ResolvedProxyConfig): Record<string, unknown> {
    if (host.security !== 'tls') return {};
    const settings: Record<string, unknown> = {
        serverName: host.securityOptions.serverName || '',
        enableSessionResumption: host.securityOptions.enableSessionResumption,
    };

    if (host.securityOptions.fingerprint !== '') {
        settings.fingerprint = host.securityOptions.fingerprint;
    }

    if (host.securityOptions.alpn) {
        settings.alpn = host.securityOptions.alpn.split(',');
    }

    if (host.securityOptions.pinnedPeerCertSha256) {
        settings.pinnedPeerCertSha256 = host.securityOptions.pinnedPeerCertSha256;
    }

    if (host.securityOptions.verifyPeerCertByName) {
        settings.verifyPeerCertByName = host.securityOptions.verifyPeerCertByName;
    }

    if (host.securityOptions.echForceQuery) {
        settings.echForceQuery = host.securityOptions.echForceQuery;
    }

    if (host.securityOptions.echConfigList) {
        settings.echConfigList = host.securityOptions.echConfigList;
    }

    if (host.securityOptions.echSockopt) {
        settings.echSockopt = host.securityOptions.echSockopt;
    }

    if (host.securityOptions.cipherSuites) {
        settings.cipherSuites = host.securityOptions.cipherSuites;
    }

    return settings;
}

function buildRealitySettings(host: ResolvedProxyConfig): Record<string, unknown> {
    if (host.security !== 'reality') return {};
    const settings: Record<string, unknown> = {
        serverName: host.securityOptions.serverName,
    };

    if (host.securityOptions.publicKey) settings.publicKey = host.securityOptions.publicKey;
    if (host.securityOptions.mldsa65Verify)
        settings.mldsa65Verify = host.securityOptions.mldsa65Verify;
    if (host.securityOptions.shortId) settings.shortId = host.securityOptions.shortId;
    if (host.securityOptions.spiderX) settings.spiderX = host.securityOptions.spiderX;
    if (host.securityOptions.fingerprint !== '')
        settings.fingerprint = host.securityOptions.fingerprint;

    return settings;
}

@Injectable()
export class XrayJsonGeneratorService {
    private readonly logger = new Logger(XrayJsonGeneratorService.name);

    constructor(
        private readonly subscriptionTemplateService: SubscriptionTemplateService,
        private readonly clientXraySnippets: ClientXraySnippetsService,
    ) {}

    public async generateConfig(params: IGenerateConfigParams): Promise<string> {
        const {
            hosts,
            isExtendedClient,
            mapperContext,
            overrideTemplateName,
            ignoreHostXrayJsonTemplate = false,
        } = params;

        try {
            const templateContent = (await this.subscriptionTemplateService.getCachedTemplateByType(
                'XRAY_JSON',
                overrideTemplateName,
            )) as unknown as XrayJsonConfig;

            const selectedTemplates: [ResolvedProxyConfig, XrayJsonConfig][] = [];
            for (const host of hosts) {
                if (host.metadata.isHidden) continue;
                if (host.metadata.excludeFromSubscriptionTypes.includes('XRAY_JSON')) continue;

                selectedTemplates.push([
                    host,
                    ignoreHostXrayJsonTemplate
                        ? templateContent
                        : ((host.clientOverrides.xrayJsonTemplate as XrayJsonConfig) ??
                          templateContent),
                ]);
            }

            const templates = new Set(selectedTemplates.map(([, template]) => template));
            const names = new Set([...templates].flatMap(collectClientXraySnippetNames));
            const snippets = await this.clientXraySnippets.findByNames([...names]);
            const expandedTemplates = new Map(
                [...templates].map((template) => [
                    template,
                    expandClientXraySnippets(template, snippets),
                ]),
            );

            const configs: XrayJsonConfig[] = [];
            for (const [host, template] of selectedTemplates) {
                const baseTemplate = expandedTemplates.get(template) ?? template;
                if (baseTemplate.remnawave) {
                    const injected = this.applyRemnawaveInjector(
                        baseTemplate,
                        host,
                        hosts,
                        isExtendedClient,
                        mapperContext,
                    );
                    if (injected) configs.push(injected);
                    continue;
                }

                const outboundConfig = this.buildOutboundConfig(
                    host,
                    isExtendedClient,
                    mapperContext,
                );
                if (!outboundConfig) continue;

                configs.push({
                    ...baseTemplate,
                    outbounds: [...outboundConfig.outbounds, ...(baseTemplate.outbounds ?? [])],
                    remarks: outboundConfig.remarks,
                    meta: outboundConfig.meta,
                });
            }

            return JSON.stringify(configs, null, 0);
        } catch (error) {
            this.logger.error(`Error generating xray-json config: ${error}`);
            return '';
        }
    }

    private buildOutboundConfig(
        host: ResolvedProxyConfig,
        isExtendedClient: boolean,
        mapperContext: IHostMapperContext,
        tag = 'proxy',
    ): XrayJsonConfig | null {
        try {
            const outbound = this.buildOutbound(host, tag, mapperContext);

            const config: XrayJsonConfig = {
                remarks: host.finalRemark,
                outbounds: [outbound],
            };

            if (isExtendedClient && host.clientOverrides.serverDescription) {
                config.meta = {
                    serverDescription: Buffer.from(
                        host.clientOverrides.serverDescription,
                        'base64',
                    ).toString(),
                };
            }

            return config;
        } catch (error) {
            this.logger.error(`Error creating config for host: ${error}`);
            return null;
        }
    }

    private buildOutbound(
        host: ResolvedProxyConfig,
        tag: string,
        mapperContext: IHostMapperContext,
    ): Outbound {
        const outbound: Outbound = {
            tag,
            protocol: host.protocol,
            settings: this.buildProtocolSettings(host),
            streamSettings: this.buildStreamSettings(host),
        };

        if (host.protocol !== 'masque' && isNonEmptyObject(host.mux)) {
            // eslint-disable-next-line @typescript-eslint/no-unused-vars
            const { smux: _, ...mux } = host.mux;
            if (Object.keys(mux).length > 0) {
                outbound.mux = mux;
            }
        }

        return applyHostMapper(outbound, host.clientOverrides.mapper.xrayJson, host, mapperContext);
    }

    private buildTransportEntry(host: ResolvedProxyConfig): object {
        switch (host.transport) {
            case 'ws':
                return { wsSettings: TRANSPORT_BUILDERS.ws(host) };
            case 'httpupgrade':
                return { httpupgradeSettings: TRANSPORT_BUILDERS.httpupgrade(host) };
            case 'tcp':
                return { tcpSettings: TRANSPORT_BUILDERS.tcp(host) };
            case 'xhttp':
                return { xhttpSettings: TRANSPORT_BUILDERS.xhttp(host) };
            case 'grpc':
                return { grpcSettings: TRANSPORT_BUILDERS.grpc(host) };
            case 'kcp':
                return { kcpSettings: TRANSPORT_BUILDERS.kcp(host) };
            case 'hysteria':
                return { hysteriaSettings: TRANSPORT_BUILDERS.hysteria(host) };
            case 'masque':
                return { masqueSettings: TRANSPORT_BUILDERS.masque(host) };
        }
    }

    private buildProtocolSettings(host: ResolvedProxyConfig): object {
        switch (host.protocol) {
            case 'vless':
                return PROTOCOL_BUILDERS.vless(host);
            case 'trojan':
                return PROTOCOL_BUILDERS.trojan(host);
            case 'shadowsocks':
                return PROTOCOL_BUILDERS.shadowsocks(host);
            case 'hysteria':
                return PROTOCOL_BUILDERS.hysteria(host);
            case 'masque':
                return PROTOCOL_BUILDERS.masque(host);
        }
    }

    private buildSecurityEntry(host: ResolvedProxyConfig): object {
        switch (host.security) {
            case 'tls':
                return {
                    security: 'tls',
                    tlsSettings: buildTlsSettings(host),
                };
            case 'reality':
                return {
                    security: 'reality',
                    realitySettings: buildRealitySettings(host),
                };
            case 'none':
                return { security: 'none' };
            default:
                return {};
        }
    }

    private buildStreamSettings(host: ResolvedProxyConfig): StreamSettings {
        return {
            network: host.transport,
            ...this.buildTransportEntry(host),
            ...this.buildSecurityEntry(host),
            ...(host.streamOverrides.sockopt && { sockopt: host.streamOverrides.sockopt }),
            ...(host.streamOverrides.finalMask && { finalmask: host.streamOverrides.finalMask }),
        };
    }

    private buildTaggedOutbounds(
        hosts: ResolvedProxyConfig[],
        {
            tagPrefix,
            useHostRemarkAsTag,
            useHostTagAsTag,
        }: { tagPrefix?: string; useHostRemarkAsTag?: boolean; useHostTagAsTag?: boolean },
        mapperContext: IHostMapperContext,
    ): Outbound[] {
        if (useHostRemarkAsTag) {
            return hosts.map((h) => this.buildOutbound(h, h.finalRemark, mapperContext));
        }

        if (useHostTagAsTag) {
            return hosts.map((h) =>
                this.buildOutbound(h, h.metadata.tags[0] || h.finalRemark, mapperContext),
            );
        }

        const proxyTag = tagPrefix ?? 'proxy';
        return hosts.map((h, i) =>
            this.buildOutbound(h, i === 0 ? proxyTag : `${proxyTag}-${i + 1}`, mapperContext),
        );
    }

    private parseRegex(pattern: string): RegExp | null {
        try {
            return new RegExp(pattern);
        } catch {
            this.logger.error(`Invalid regex pattern for injectHosts entry: ${pattern}`);
            return null;
        }
    }

    private resolveHosts(
        selector: TRemnawaveInjectorSelector,
        selectFrom: TRemnawaveInjectorSelectFrom,
        host: ResolvedProxyConfig,
        allHosts: ResolvedProxyConfig[],
    ): ResolvedProxyConfig[] {
        const source = selectFrom ?? 'HIDDEN';
        const recipientUuid = host.metadata.uuid;
        let candidates: ResolvedProxyConfig[] = [];
        switch (source) {
            case 'ALL':
                candidates = allHosts.filter((h) => h.metadata.uuid !== recipientUuid);
                break;
            case 'HIDDEN':
                candidates = allHosts.filter(
                    (h) => h.metadata.isHidden && h.metadata.uuid !== recipientUuid,
                );
                break;
            case 'NOT_HIDDEN':
                candidates = allHosts.filter(
                    (h) => !h.metadata.isHidden && h.metadata.uuid !== recipientUuid,
                );
                break;
        }

        switch (selector.type) {
            case 'uuids':
                return selector.values
                    .map((uuid) => candidates.find((h) => h.metadata.uuid === uuid))
                    .filter(Boolean) as ResolvedProxyConfig[];

            case 'remarkRegex': {
                const regex = this.parseRegex(selector.pattern);
                if (!regex) return [];
                return candidates.filter((h) => regex.test(h.finalRemark));
            }

            case 'sameTagAsRecipient':
                return candidates.filter(
                    (h) =>
                        h.metadata.tags.length > 0 &&
                        host.metadata.tags.length > 0 &&
                        h.metadata.tags.some((t) => host.metadata.tags.includes(t)),
                );

            case 'tagRegex': {
                const regex = this.parseRegex(selector.pattern);
                if (!regex) return [];
                return candidates.filter(
                    (h) => h.metadata.tags.length > 0 && h.metadata.tags.some((t) => regex.test(t)),
                );
            }
        }
    }

    private applyRemnawaveInjector(
        baseTemplate: XrayJsonConfig,
        host: ResolvedProxyConfig,
        allHosts: ResolvedProxyConfig[],
        isExtendedClient: boolean,
        mapperContext: IHostMapperContext,
    ): XrayJsonConfig | null {
        const { remnawave: injector, ...template } = baseTemplate;
        if (!injector) return null;
        if (!injector.injectHosts && !injector.addVirtualHostAsOutbound) return null;

        const injectedOutbounds = [
            ...(injector.addVirtualHostAsOutbound
                ? [this.buildOutbound(host, 'proxy', mapperContext)]
                : []),
            ...(injector.injectHosts ?? []).flatMap((entry) => {
                return this.buildTaggedOutbounds(
                    this.resolveHosts(entry.selector, entry.selectFrom, host, allHosts),
                    {
                        tagPrefix: entry.tagPrefix,
                        useHostRemarkAsTag: entry.useHostRemarkAsTag,
                        useHostTagAsTag: entry.useHostTagAsTag,
                    },
                    mapperContext,
                );
            }),
        ];

        const config: XrayJsonConfig = {
            ...template,
            outbounds: [...injectedOutbounds, ...template.outbounds],
            remarks: host.finalRemark,
        };

        if (isExtendedClient && host.clientOverrides.serverDescription) {
            config.meta = {
                serverDescription: Buffer.from(
                    host.clientOverrides.serverDescription,
                    'base64',
                ).toString(),
            };
        }

        return config;
    }
}
