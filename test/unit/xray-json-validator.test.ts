import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { DEFAULT_TEMPLATE_XRAY_JSON } from '@modules/subscription-template/constants';
import {
    safeParseJsonObject,
    validateXrayJsonTemplate,
} from '@modules/subscription-template/remote/xray-json-template.validator';

import { DIGNEZZZ_MOBILE_STRUCTURAL_FIXTURE } from '../fixtures/dignezzz-config-mobile.fixture';

describe('xray-json-template.validator', () => {
    it('accepts the DigneZzZ mobile structural fixture and default Xray JSON template', () => {
        const dignezzzRes = validateXrayJsonTemplate(DIGNEZZZ_MOBILE_STRUCTURAL_FIXTURE);
        assert.deepEqual(dignezzzRes, { ok: true });

        const defaultRes = validateXrayJsonTemplate(DEFAULT_TEMPLATE_XRAY_JSON);
        assert.deepEqual(defaultRes, { ok: true });
    });

    it('accepts forward-compatible unknown Xray sections alongside recognized ones', () => {
        const res = validateXrayJsonTemplate({
            fakedns: [{ ipPool: '198.18.0.0/15', poolSize: 65535 }],
            observatory: { subjectSelector: ['proxy'] },
            outbounds: [{ tag: 'direct', protocol: 'freedom' }],
            routing: {
                rules: [{ type: 'field', network: 'tcp,udp', outboundTag: 'proxy' }],
            },
        });
        assert.deepEqual(res, { ok: true });
    });

    it('rejects invalid JSON, HTML responses, arrays, primitives, and prototype pollution', () => {
        for (const payload of [
            '',
            '<html><body>Not Found</body></html>',
            '{invalid-json',
            '[1, 2, 3]',
            '"just a string"',
            '123',
            '{"outbounds":[],"__proto__":{"polluted":true}}',
            '{"outbounds":[],"nested":{"constructor":{"prototype":{"x":1}}}}',
        ]) {
            const parsed = safeParseJsonObject(payload);
            assert.equal(parsed.ok, false, `Expected parse rejection for ${payload}`);
        }
    });

    it('rejects duplicate outbound tags and direct conflict with generated proxy outbound', () => {
        const duplicate = validateXrayJsonTemplate({
            outbounds: [
                { tag: 'direct', protocol: 'freedom' },
                { tag: 'direct', protocol: 'blackhole' },
            ],
        });
        assert.equal(duplicate.ok, false);
        if (!duplicate.ok) assert.match(duplicate.reason, /Duplicate outbound tag/);

        const proxyConflict = validateXrayJsonTemplate({
            outbounds: [
                { tag: 'proxy', protocol: 'vless' },
                { tag: 'direct', protocol: 'freedom' },
            ],
        });
        assert.equal(proxyConflict.ok, false);
        if (!proxyConflict.ok) assert.match(proxyConflict.reason, /proxy/);
    });

    it('validates routing outboundTag, balancerTag, and balancer selectors', () => {
        const unknownOutboundTag = validateXrayJsonTemplate({
            outbounds: [{ tag: 'direct', protocol: 'freedom' }],
            routing: {
                rules: [{ type: 'field', outboundTag: 'missing-tag' }],
            },
        });
        assert.equal(unknownOutboundTag.ok, false);

        const unknownBalancerTag = validateXrayJsonTemplate({
            outbounds: [{ tag: 'direct', protocol: 'freedom' }],
            routing: {
                rules: [{ type: 'field', balancerTag: 'missing-balancer' }],
            },
        });
        assert.equal(unknownBalancerTag.ok, false);

        const validBalancer = validateXrayJsonTemplate({
            outbounds: [{ tag: 'direct', protocol: 'freedom' }],
            routing: {
                balancers: [{ tag: 'bal', selector: ['proxy'], fallbackTag: 'direct' }],
                rules: [{ type: 'field', balancerTag: 'bal' }],
            },
        });
        assert.deepEqual(validBalancer, { ok: true });
    });

    it('rejects remnawave injector blocks in remote templates for MVP safety', () => {
        for (const payload of [
            {
                outbounds: [{ tag: 'direct', protocol: 'freedom' }],
                remnawave: {
                    addVirtualHostAsOutbound: true,
                    injectHosts: [
                        {
                            selector: { type: 'tagRegex', pattern: '^NL' },
                            selectFrom: 'ALL',
                            tagPrefix: 'nl',
                        },
                    ],
                },
            },
            {
                outbounds: [{ tag: 'direct', protocol: 'freedom' }],
                remnawave: { addVirtualHostAsOutbound: false },
            },
        ]) {
            const res = validateXrayJsonTemplate(payload);
            assert.equal(res.ok, false);
            if (!res.ok) {
                assert.match(res.reason, /remnawave/i);
            }
        }
    });

    it('rejects NUL bytes and excessive JSON nesting depth', () => {
        const nulValue = safeParseJsonObject(
            '{"outbounds":[{"tag":"a\\u0000b","protocol":"freedom"}]}',
        );
        assert.equal(nulValue.ok, false);

        const nulKey = safeParseJsonObject('{"outbounds":[],"a\\u0000b":1}');
        assert.equal(nulKey.ok, false);

        let nested: Record<string, unknown> = { tag: 'direct', protocol: 'freedom' };
        for (let i = 0; i < 66; i += 1) {
            nested = { next: nested };
        }
        const deepRes = validateXrayJsonTemplate({ outbounds: [], nested });
        assert.equal(deepRes.ok, false);
    });
});
