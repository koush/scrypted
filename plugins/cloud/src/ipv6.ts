import { isIPv6 } from 'net';

export function encodeIpv6Label(address: string) {
    if (!address || address.includes('%') || !isIPv6(address))
        return;

    let normalized = address.toLowerCase();
    const lastColon = normalized.lastIndexOf(':');
    const tail = normalized.slice(lastColon + 1);
    if (tail.includes('.')) {
        const octets = tail.split('.').map(Number);
        if (octets.length !== 4 || octets.some(octet => !Number.isInteger(octet) || octet < 0 || octet > 255))
            return;
        const high = ((octets[0] << 8) | octets[1]).toString(16);
        const low = ((octets[2] << 8) | octets[3]).toString(16);
        normalized = `${normalized.slice(0, lastColon + 1)}${high}:${low}`;
    }

    const halves = normalized.split('::');
    if (halves.length > 2)
        return;
    const left = halves[0] ? halves[0].split(':') : [];
    const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];

    let groups: string[];
    if (halves.length === 1) {
        if (left.length !== 8)
            return;
        groups = left;
    }
    else {
        const missing = 8 - left.length - right.length;
        if (missing < 1)
            return;
        groups = [...left, ...Array(missing).fill('0'), ...right];
    }

    if (groups.length !== 8 || groups.some(group => !/^[0-9a-f]{1,4}$/.test(group)))
        return;
    return groups.map(group => group.padStart(4, '0')).join('-');
}
