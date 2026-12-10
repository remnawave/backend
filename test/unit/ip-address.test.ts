import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { isPublicIp } from '@modules/subscription-template/remote/ip-address.util';

describe('isPublicIp', () => {
    it('accepts global public IPv4 and IPv6 addresses', () => {
        for (const ip of [
            '1.1.1.1',
            '8.8.8.8',
            '9.9.9.9',
            '100.63.255.255',
            '100.128.0.1',
            '172.15.255.255',
            '172.32.0.1',
            '185.199.108.133',
            '140.82.121.4',
            '223.255.255.254',
            '2606:4700:4700::1111',
            '2001:4860:4860::8888',
            '2606:50c0:8000::154',
            '3fff:1000::1',
        ]) {
            assert.equal(isPublicIp(ip), true, `Expected ${ip} to be public`);
        }
    });

    it('rejects private, loopback, link-local, metadata, CGNAT, multicast, and reserved IPv4 addresses', () => {
        for (const ip of [
            '0.0.0.0',
            '0.1.2.3',
            '10.0.0.1',
            '10.255.255.254',
            '100.64.0.1',
            '100.100.100.200', // Alibaba metadata
            '100.127.255.254',
            '127.0.0.1',
            '127.255.255.254',
            '169.254.0.1',
            '169.254.169.254', // AWS/GCP/Azure metadata
            '172.16.0.1',
            '172.31.255.254',
            '192.0.0.1',
            '192.0.2.1',
            '192.88.99.1',
            '192.168.0.1',
            '192.168.1.1',
            '198.18.0.1',
            '198.19.255.254',
            '198.51.100.1',
            '203.0.113.1',
            '224.0.0.1',
            '239.255.255.250',
            '240.0.0.1',
            '255.255.255.255',
        ]) {
            assert.equal(isPublicIp(ip), false, `Expected ${ip} to be rejected`);
        }
    });

    it('rejects non-public IPv6 ranges, zone IDs, and IPv4-mapped private IPv6', () => {
        for (const ip of [
            '::',
            '::1',
            'fe80::1',
            'fe80::1%en0',
            'fc00::1',
            'fd00:ec2::254', // AWS IPv6 IMDS
            'fd12:3456:789a::1',
            'ff02::1',
            '2001:db8::1',
            '2001:0000::1', // Teredo
            '2001:0001::1', // PCP anycast
            '2001:0002::1', // Benchmarking
            '2001:0003::1', // AMT
            '2001:0004:0112::1', // AS112-v6
            '2001:0005::1', // LISP
            '2001:0010::1', // ORCHID
            '2001:0020::1', // ORCHIDv2
            '2001:0030::1', // Drone Remote ID
            '2002:7f00:0001::1', // 6to4 embedding 127.0.0.1
            '3fff::1', // RFC 9637 documentation
            '64:ff9b::127.0.0.1', // NAT64
            '1000::1', // Outside 2000::/3 Global Unicast
            '4000::1', // Outside 2000::/3 Global Unicast
            '::ffff:127.0.0.1',
            '::ffff:10.0.0.1',
            '::ffff:169.254.169.254',
            '::ffff:172.16.0.1',
            '::ffff:192.168.1.1',
            '::ffff:7f00:1',
            '::ffff:a9fe:a9fe',
            '0177.0.0.1', // Octal IPv4 literal
            '2130706433', // Integer IPv4 literal
            '0x7f000001', // Hex IPv4 literal
            '127.1', // Shorthand IPv4 literal
            '',
            'not-an-ip',
            ' 1.1.1.1',
        ]) {
            assert.equal(isPublicIp(ip), false, `Expected ${ip} to be rejected`);
        }
    });

    it('accepts IPv4-mapped IPv6 only when the embedded IPv4 is public', () => {
        assert.equal(isPublicIp('::ffff:1.1.1.1'), true);
        assert.equal(isPublicIp('::ffff:0808:0808'), true);
    });
});
