import ipaddr from 'ipaddr.js';
import { isIP } from 'node:net';

/**
 * Returns true only if the IP literal is a canonical, globally routable public IPv4 or IPv6 address.
 * Relies on `node:net` `isIP` to reject octal/hex/integer/shorthand IPv4 bypasses and zone IDs,
 * and `ipaddr.js` (default-deny outside IPv4 unicast and IPv6 2000::/3 Global Unicast) for ranges.
 */
export function isPublicIp(ip: string): boolean {
    if (!ip || typeof ip !== 'string' || /\s/.test(ip) || ip.includes('%') || isIP(ip) === 0) {
        return false;
    }

    try {
        const parsed = ipaddr.parse(ip);
        if (parsed.kind() === 'ipv4') {
            return parsed.range() === 'unicast';
        }

        if (parsed.range() === 'ipv4Mapped') {
            return (parsed as ipaddr.IPv6).toIPv4Address().range() === 'unicast';
        }

        const v6 = parsed as ipaddr.IPv6;
        // Default-deny anything outside Global Unicast (2000::/3) plus RFC 6890 special ranges.
        return v6.range() === 'unicast' && (v6.parts[0] & 0xe000) === 0x2000;
    } catch {
        return false;
    }
}
