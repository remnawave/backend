import type { TRemnawaveInjector, TVlessOutboundFormat } from '@libs/contracts/models';

import { IHostMapperContext } from '@modules/subscription-template/host-mapper';
import {
    IVlessProtocolOptions,
    ResolvedProxyConfig,
} from '@modules/subscription-template/resolve-proxy/interfaces';

export interface StreamSettings {
    network: string;
    security?: string;
    wsSettings?: unknown;
    tcpSettings?: unknown;
    rawSettings?: unknown;
    xhttpSettings?: unknown;
    tlsSettings?: unknown;
    httpupgradeSettings?: unknown;
    realitySettings?: unknown;
    grpcSettings?: unknown;
    sockopt?: unknown;
    kcpSettings?: unknown;
    finalmask?: unknown;
}

export interface OutboundSettings {
    address?: string;
    port?: number;
    id?: string;
    encryption?: string;
    flow?: string;
    vnext?: Array<{
        address: string;
        port: number;
        users: IVlessProtocolOptions[];
    }>;
    servers?: Array<{
        address: string;
        port: number;
        password?: string;
        email?: string;
        method?: string;
        uot?: boolean;
        ivCheck?: boolean;
    }>;
}

export interface Outbound {
    tag: string;
    protocol: string;
    settings: OutboundSettings;
    streamSettings?: StreamSettings;
    mux?: unknown;
}

export interface XrayJsonConfig {
    remarks: string;
    outbounds: Outbound[];
    meta?: {
        serverDescription?: string;
    };
    remnawave?: TRemnawaveInjector;
}

export interface IGenerateConfigParams {
    hosts: ResolvedProxyConfig[];
    isExtendedClient: boolean;
    mapperContext: IHostMapperContext;
    overrideTemplateName?: string;
    vlessOutboundFormat?: TVlessOutboundFormat;
    ignoreHostXrayJsonTemplate?: boolean;
}
