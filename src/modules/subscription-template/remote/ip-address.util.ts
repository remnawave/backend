import { isIPv4, isIPv6 } from 'node:net';

/**
 * Parses a canonical dotted-quad IPv4 string into an unsigned 32-bit integer.
 */
export function parseIpv4ToUint32(ip: string): number | null {
    if (!isIPv4(ip)) {
        return null;
    }

    const parts = ip.split('.');
    if (parts.length !== 4) {
        return null;
    }

    let result = 0;
    for (const part of parts) {
        if (!/^(?:0|[1-9]\d{0,2})$/.test(part)) {
            return null;
        }
        const octet = Number(part);
        if (octet < 0 || octet > 255) {
            return null;
        }
        result = ((result << 8) | octet) >>> 0;
    }

    return result;
}

/**
 * Parses an IPv6 address (without zone ID or brackets) into 8 16-bit hextets.
 */
export function parseIpv6ToHextets(rawIp: string): number[] | null {
    if (!rawIp || rawIp.includes('%') || /\s/.test(rawIp)) {
        return null;
    }

    const ip = rawIp.toLowerCase();
    if (!isIPv6(ip)) {
        return null;
    }

    const doubleColonParts = ip.split('::');
    if (doubleColonParts.length > 2) {
        return null;
    }

    const expandSide = (side: string): number[] | null => {
        if (side === '') {
            return [];
        }
        const tokens = side.split(':');
        const hextets: number[] = [];

        for (let i = 0; i < tokens.length; i += 1) {
            const token = tokens[i];
            if (token === '') {
                return null;
            }

            if (token.includes('.')) {
                if (i !== tokens.length - 1) {
                    return null;
                }
                const ipv4 = parseIpv4ToUint32(token);
                if (ipv4 === null) {
                    return null;
                }
                hextets.push((ipv4 >>> 16) & 0xffff, ipv4 & 0xffff);
            } else {
                if (!/^[0-9a-f]{1,4}$/.test(token)) {
                    return null;
                }
                hextets.push(Number.parseInt(token, 16));
            }
        }

        return hextets;
    };

    if (doubleColonParts.length === 1) {
        const hextets = expandSide(doubleColonParts[0]);
        return hextets && hextets.length === 8 ? hextets : null;
    }

    const left = expandSide(doubleColonParts[0]);
    const right = expandSide(doubleColonParts[1]);
    if (!left || !right) {
        return null;
    }

    const missing = 8 - (left.length + right.length);
    if (missing < 1) {
        return null;
    }

    return [...left, ...Array.from({ length: missing }, () => 0), ...right];
}

function isPublicIpv4Uint32(ip: number): boolean {
    const first = (ip >>> 24) & 0xff;
    const second = (ip >>> 16) & 0xff;
    const third = (ip >>> 8) & 0xff;

    // 0.0.0.0/8 ("This network")
    if (first === 0) return false;
    // 10.0.0.0/8 (Private)
    if (first === 10) return false;
    // 100.64.0.0/10 (CGNAT + Alibaba Cloud metadata 100.100.100.200)
    if (first === 100 && second >= 64 && second <= 127) return false;
    // 127.0.0.0/8 (Loopback)
    if (first === 127) return false;
    // 169.254.0.0/16 (Link-local & cloud metadata 169.254.169.254)
    if (first === 169 && second === 254) return false;
    // 172.16.0.0/12 (Private)
    if (first === 172 && second >= 16 && second <= 31) return false;
    // 192.0.0.0/24 (IETF protocol assignments)
    if (first === 192 && second === 0 && third === 0) return false;
    // 192.0.2.0/24 (TEST-NET-1)
    if (first === 192 && second === 0 && third === 2) return false;
    // 192.88.99.0/24 (6to4 relay anycast, deprecated)
    if (first === 192 && second === 88 && third === 99) return false;
    // 192.168.0.0/16 (Private)
    if (first === 192 && second === 168) return false;
    // 198.18.0.0/15 (Benchmarking)
    if (first === 198 && (second === 18 || second === 19)) return false;
    // 198.51.100.0/24 (TEST-NET-2)
    if (first === 198 && second === 51 && third === 100) return false;
    // 203.0.113.0/24 (TEST-NET-3)
    if (first === 203 && second === 0 && third === 113) return false;
    // 224.0.0.0/4 (Multicast) and 240.0.0.0/4 (Reserved / Broadcast)
    if (first >= 224) return false;

    return true;
}

function isPublicIpv6Hextets(h: number[]): boolean {
    // IPv4-mapped IPv6 ::ffff:0:0/96 -> delegate to IPv4 check
    if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0xffff) {
        const ipv4 = (((h[6] & 0xffff) << 16) | (h[7] & 0xffff)) >>> 0;
        return isPublicIpv4Uint32(ipv4);
    }

    // Default-deny: only allow Global Unicast 2000::/3
    if ((h[0] & 0xe000) !== 0x2000) {
        return false;
    }

    // Exclude special-purpose allocations inside 2000::/3 (RFC 6890 / RFC 9637)
    // 2001:0000::/32 (Teredo)
    if (h[0] === 0x2001 && h[1] === 0x0000) return false;
    // 2001:0001::1/128 and 2001:0001::2/128 (PCP / TURN anycast)
    if (
        h[0] === 0x2001 &&
        h[1] === 0x0001 &&
        h[2] === 0 &&
        h[3] === 0 &&
        h[4] === 0 &&
        h[5] === 0 &&
        h[6] === 0 &&
        (h[7] === 1 || h[7] === 2)
    ) {
        return false;
    }
    // 2001:0002::/48 (Benchmarking)
    if (h[0] === 0x2001 && h[1] === 0x0002 && h[2] === 0x0000) return false;
    // 2001:0003::/32 (AMT)
    if (h[0] === 0x2001 && h[1] === 0x0003) return false;
    // 2001:0004:0112::/48 (AS112-v6)
    if (h[0] === 0x2001 && h[1] === 0x0004 && h[2] === 0x0112) return false;
    // 2001:0005::/32 (EID / LISP)
    if (h[0] === 0x2001 && h[1] === 0x0005) return false;
    // 2001:0010::/28 (ORCHID), 2001:0020::/28 (ORCHIDv2), 2001:0030::/28 (Drone Remote ID)
    if (
        h[0] === 0x2001 &&
        ((h[1] & 0xfff0) === 0x0010 || (h[1] & 0xfff0) === 0x0020 || (h[1] & 0xfff0) === 0x0030)
    ) {
        return false;
    }
    // 2001:0db8::/32 (Documentation)
    if (h[0] === 0x2001 && h[1] === 0x0db8) return false;
    // 2002::/16 (6to4 - can embed private IPv4)
    if (h[0] === 0x2002) return false;
    // 3fff::/20 (Documentation RFC 9637)
    if (h[0] === 0x3fff && (h[1] & 0xf000) === 0x0000) return false;

    return true;
}

/**
 * Returns true only if the IP literal is a globally routable public IPv4 or IPv6 address.
 */
export function isPublicIp(ip: string): boolean {
    if (!ip || typeof ip !== 'string' || /\s/.test(ip) || ip.includes('%')) {
        return false;
    }

    const ipv4 = parseIpv4ToUint32(ip);
    if (ipv4 !== null) {
        return isPublicIpv4Uint32(ipv4);
    }

    const ipv6 = parseIpv6ToHextets(ip);
    if (ipv6 !== null) {
        return isPublicIpv6Hextets(ipv6);
    }

    return false;
}
