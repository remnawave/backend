import type { ResolvedProxyConfig } from '../src/modules/subscription-template/resolve-proxy/interfaces';
import type { SubscriptionTemplateService } from '../src/modules/subscription-template/subscription-template.service';

import assert from 'node:assert/strict';
import { test } from 'node:test';

import { ResponseRuleModificationsSchema } from '../libs/contract/models/response-rules';
import { XrayJsonGeneratorService } from '../src/modules/subscription-template/generators/xray-json.generator.service';

const address = 'example.com';
const port = 443;
const user = { id: '00000000-0000-4000-8000-000000000001', encryption: 'none', flow: '' } as const;
const host: ResolvedProxyConfig = {
    finalRemark: 'Test',
    address,
    port,
    protocol: 'vless',
    protocolOptions: { ...user, encryption: '' },
    transport: 'tcp',
    transportOptions: { header: null },
    streamOverrides: { finalMask: null, sockopt: null },
    mux: null,
    security: 'none',
    clientOverrides: {
        mapper: {},
        xrayJsonTemplate: null,
        serverDescription: null,
        shuffleHost: false,
        mihomoIpVersion: null,
        mihomoX25519: false,
    },
    metadata: {
        uuid: '00000000-0000-4000-8000-000000000002',
        remark: 'Test',
        tags: [],
        excludeFromSubscriptionTypes: [],
        inboundTag: 'test',
        configProfileUuid: null,
        configProfileInboundUuid: null,
        isDisabled: false,
        isHidden: false,
        viewPosition: 0,
        vlessRouteId: null,
        rawInbound: null,
    },
};

const generator = new XrayJsonGeneratorService({
    getCachedTemplateByType: async () => ({ outbounds: [] }),
} as unknown as SubscriptionTemplateService);

async function generate(format?: 'flat' | 'legacy', hosts: ResolvedProxyConfig[] = [host]) {
    const json = await generator.generateConfig({
        hosts,
        isExtendedClient: false,
        mapperContext: { srrRuleName: 'Old clients' },
        vlessOutboundFormat: format,
    });
    return JSON.parse(json)[0].outbounds;
}

test('the rule schema retains both formats and rejects unknown values', () => {
    for (const vlessOutboundFormat of ['legacy', 'flat']) {
        const mods = { vlessOutboundFormat };
        assert.deepEqual(ResponseRuleModificationsSchema.parse(mods), mods);
    }
    assert.throws(() => ResponseRuleModificationsSchema.parse({ vlessOutboundFormat: 'auto' }));
});

test('legacy is opt-in and does not change subsequent requests', async () => {
    const [legacy] = await generate('legacy');
    assert.deepEqual(legacy.settings, { vnext: [{ address, port, users: [user] }] });
    const [flat] = await generate();
    assert.deepEqual(flat.settings, { address, port, ...user });
    assert.deepEqual(await generate('flat'), [flat]);
    assert.deepEqual(legacy, { ...flat, settings: legacy.settings });
});

test('legacy preserves VLESS user options and leaves other protocols unchanged', async () => {
    const options = { ...user, encryption: 'custom', flow: 'xtls-rprx-vision' } as const;
    const [legacy] = await generate('legacy', [{ ...host, protocolOptions: options }]);
    assert.deepEqual(legacy.settings.vnext[0].users, [options]);

    const trojan = { ...host, protocol: 'trojan' as const, protocolOptions: { password: 'test' } };
    const [outbound] = await generate('legacy', [trojan]);
    assert.deepEqual(outbound.settings, { address, port, password: 'test' });
});

test('injected hosts use the selected shape before mapping and leave static outbounds alone', async () => {
    const peerUuid = '00000000-0000-4000-8000-000000000003';
    const direct = { tag: 'direct', protocol: 'freedom' };
    const template = {
        remnawave: {
            addVirtualHostAsOutbound: true,
            injectHosts: [{ tagPrefix: 'peer', selector: { type: 'uuids', values: [peerUuid] } }],
        },
        outbounds: [direct],
    };
    const virtual = {
        ...host,
        clientOverrides: { ...host.clientOverrides, xrayJsonTemplate: template },
    };
    const peer = {
        ...host,
        metadata: { ...host.metadata, uuid: peerUuid, isHidden: true },
        clientOverrides: {
            ...host.clientOverrides,
            mapper: {
                xrayJson: [
                    {
                        op: 'set' as const,
                        when: { srrRule: ['Old clients'] },
                        to: 'settings.vnext[0].users[0].flow',
                        value: 'xtls-rprx-vision',
                    },
                ],
            },
        },
    };
    const outbounds = await generate('legacy', [virtual, peer]);
    assert.deepEqual(outbounds[0].settings, { vnext: [{ address, port, users: [user] }] });
    assert.deepEqual(outbounds[1].settings, {
        vnext: [{ address, port, users: [{ ...user, flow: 'xtls-rprx-vision' }] }],
    });
    assert.deepEqual(outbounds[2], direct);
});
