/**
 * Minimal structural equivalent of DigneZzZ/routing v2ray/config-mobile.json
 * (reference commit: e8d30e4108c0d18218946731766bd146858cacfc) for offline CI tests.
 */
export const DIGNEZZZ_MOBILE_STRUCTURAL_FIXTURE = {
    log: {
        loglevel: 'warning',
    },
    dns: {
        hosts: {
            'dns.google': '8.8.8.8',
        },
        servers: ['https://dns.google/dns-query', '1.1.1.1', 'localhost'],
        queryStrategy: 'UseIP',
    },
    inbounds: [
        {
            tag: 'socks',
            port: 10808,
            listen: '127.0.0.1',
            protocol: 'socks',
            settings: {
                auth: 'noauth',
                udp: true,
            },
            sniffing: {
                enabled: true,
                destOverride: ['http', 'tls', 'quic'],
                routeOnly: true,
            },
        },
        {
            tag: 'http',
            port: 10809,
            listen: '127.0.0.1',
            protocol: 'http',
            settings: {
                allowTransparent: false,
            },
        },
    ],
    outbounds: [
        {
            tag: 'direct',
            protocol: 'freedom',
            settings: {
                domainStrategy: 'UseIP',
            },
        },
        {
            tag: 'block',
            protocol: 'blackhole',
        },
    ],
    routing: {
        domainStrategy: 'IPIfNonMatch',
        domainMatcher: 'hybrid',
        rules: [
            {
                type: 'field',
                ip: ['geoip:private', 'geoip:ru'],
                outboundTag: 'direct',
            },
            {
                type: 'field',
                domain: ['geosite:category-ru'],
                outboundTag: 'direct',
            },
            {
                type: 'field',
                network: 'tcp,udp',
                outboundTag: 'proxy',
            },
        ],
    },
    policy: {
        levels: {
            '0': {
                handshake: 4,
                connIdle: 300,
                uplinkOnly: 2,
                downlinkOnly: 5,
            },
        },
    },
};
