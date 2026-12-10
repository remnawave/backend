import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
    sanitizeUrlForLog,
    validateAndNormalizeRemoteTemplateUrl,
} from '@modules/subscription-template/remote/remote-url.util';

describe('validateAndNormalizeRemoteTemplateUrl', () => {
    it('normalizes GitHub blob URLs including the real DigneZzZ URL', () => {
        const res = validateAndNormalizeRemoteTemplateUrl(
            'https://github.com/DigneZzZ/routing/blob/main/v2ray/config-mobile.json',
        );
        assert.equal(res.ok, true);
        if (res.ok) {
            assert.equal(
                res.fetchUrl,
                'https://raw.githubusercontent.com/DigneZzZ/routing/main/v2ray/config-mobile.json',
            );
            assert.equal(res.isNormalizedGitHub, true);
        }
    });

    it('normalizes GitHub URLs with slashes in refs, percent-encoding, raw mode, query, and hash', () => {
        const branchWithSlash = validateAndNormalizeRemoteTemplateUrl(
            'https://github.com/my-org/xray-configs/blob/feature/v2-routing/templates/my%20config.json?plain=1#L12',
        );
        assert.equal(branchWithSlash.ok, true);
        if (branchWithSlash.ok) {
            assert.equal(
                branchWithSlash.fetchUrl,
                'https://raw.githubusercontent.com/my-org/xray-configs/feature/v2-routing/templates/my%20config.json',
            );
        }

        const rawKind = validateAndNormalizeRemoteTemplateUrl(
            'https://github.com/DigneZzZ/routing/raw/e8d30e4108c0d18218946731766bd146858cacfc/v2ray/config-mobile.json',
        );
        assert.equal(rawKind.ok, true);
        if (rawKind.ok) {
            assert.equal(
                rawKind.fetchUrl,
                'https://raw.githubusercontent.com/DigneZzZ/routing/e8d30e4108c0d18218946731766bd146858cacfc/v2ray/config-mobile.json',
            );
        }
    });

    it('keeps valid raw.githubusercontent.com and generic HTTPS URLs intact', () => {
        const rawRes = validateAndNormalizeRemoteTemplateUrl(
            'https://raw.githubusercontent.com/DigneZzZ/routing/main/v2ray/config-mobile.json',
        );
        assert.equal(rawRes.ok, true);
        if (rawRes.ok) {
            assert.equal(
                rawRes.fetchUrl,
                'https://raw.githubusercontent.com/DigneZzZ/routing/main/v2ray/config-mobile.json',
            );
            assert.equal(rawRes.isNormalizedGitHub, false);
        }

        const cdnRes = validateAndNormalizeRemoteTemplateUrl(
            'https://cdn.example.com/templates/xray.json?v=1#frag',
        );
        assert.equal(cdnRes.ok, true);
        if (cdnRes.ok) {
            assert.equal(cdnRes.fetchUrl, 'https://cdn.example.com/templates/xray.json?v=1');
        }

        const wwwGitHub = validateAndNormalizeRemoteTemplateUrl(
            'https://www.github.com/DigneZzZ/routing/blob/main/v2ray/config-mobile.json',
        );
        assert.equal(wwwGitHub.ok, true);
        if (wwwGitHub.ok) {
            assert.equal(
                wwwGitHub.fetchUrl,
                'https://raw.githubusercontent.com/DigneZzZ/routing/main/v2ray/config-mobile.json',
            );
        }

        const publicIpRes = validateAndNormalizeRemoteTemplateUrl('https://1.1.1.1/config.json');
        assert.equal(publicIpRes.ok, true);
    });

    it('rejects non-HTTPS schemes, credentials, invalid syntax, and oversized URLs', () => {
        const cases = [
            '',
            'not-a-url',
            'http://example.com/template.json',
            'file:///etc/passwd',
            'ftp://example.com/template.json',
            'https://user:pass@example.com/template.json',
            'https://token@example.com/template.json',
            'https://example.com/a\nb',
            `https://example.com/${'a'.repeat(2050)}`,
        ];

        for (const candidate of cases) {
            const res = validateAndNormalizeRemoteTemplateUrl(candidate);
            assert.equal(res.ok, false, `Expected rejection for ${candidate}`);
        }
    });

    it('rejects localhost, internal hostnames, private IP literals, and alternative IP encodings', () => {
        const blocked = [
            'https://localhost/config.json',
            'https://localhost./config.json',
            'https://api.localhost/config.json',
            'https://service.internal/config.json',
            'https://printer.local/config.json',
            'https://metadata.google.internal/computeMetadata/v1/',
            'https://127.0.0.1/config.json',
            'https://10.0.0.1/config.json',
            'https://172.16.0.1/config.json',
            'https://192.168.1.1/config.json',
            'https://169.254.169.254/latest/meta-data/',
            'https://100.100.100.200/latest/meta-data/',
            'https://[::1]/config.json',
            'https://[fe80::1]/config.json',
            'https://[fd00:ec2::254]/latest/meta-data/',
            'https://[::ffff:127.0.0.1]/config.json',
            'https://[::ffff:7f00:1]/config.json',
            // Alternative IPv4 notations canonicalized by WHATWG URL (including trailing dots)
            'https://2130706433/config.json',
            'https://0x7f000001/config.json',
            'https://0177.0.0.1/config.json',
            'https://127.1/config.json',
            'https://0x7f000001../config.json',
            'https://2130706433../config.json',
            'https://127.1../config.json',
            'https://.example.com/config.json',
        ];

        for (const candidate of blocked) {
            const res = validateAndNormalizeRemoteTemplateUrl(candidate);
            assert.equal(res.ok, false, `Expected rejection for ${candidate}`);
        }
    });

    it('rejects unsafe GitHub paths, traversal segments, and non-blob URLs', () => {
        const badGitHub = [
            'https://github.com/DigneZzZ/routing',
            'https://github.com/DigneZzZ/routing/tree/main/v2ray',
            'https://github.com/DigneZzZ/routing/blob/main',
            'https://github.com/DigneZzZ/routing/blob/main/../secret.json',
            'https://github.com/DigneZzZ/routing/blob/main/%2e%2e/secret.json',
            'https://github.com/DigneZzZ/routing/blob/main/a%2Fb.json',
            'https://github.com/DigneZzZ/routing/blob/main//config.json',
            'https://github.com:8443/DigneZzZ/routing/blob/main/a.json',
        ];

        for (const candidate of badGitHub) {
            const res = validateAndNormalizeRemoteTemplateUrl(candidate);
            assert.equal(res.ok, false, `Expected GitHub rejection for ${candidate}`);
        }
    });

    it('rejects a URL that exceeds the storage limit after normalization', () => {
        const url = `https://example.com/${'é'.repeat(350)}`;
        assert.equal(validateAndNormalizeRemoteTemplateUrl(url).ok, false);
    });

    it('omits credentials, paths, parameters and fragments from URLs in logs', () => {
        assert.equal(
            sanitizeUrlForLog(
                'https://user:pass@example.com/path/template.json?secret=abc123#frag',
            ),
            'https://example.com',
        );
        assert.equal(sanitizeUrlForLog('not-a-url'), '[invalid-url]');
    });
});
