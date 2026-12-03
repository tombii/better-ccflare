/**
 * Decide whether a /api/debug/* request may proceed, based solely on the
 * socket peer address. Client-supplied headers (x-forwarded-for etc.) must
 * never be fed here.
 *
 * Loopback is always allowed. RFC1918, CGNAT, IPv6 ULA and IPv6 link-local are
 * allowed only when the operator opts in with CCFLARE_DEBUG_ALLOW_LAN=1.
 * Everything else — including 0.0.0.0, public addresses and 169.254.0.0/16 — is
 * rejected in both modes. Unparseable input fails closed.
 */
export function isDebugAccessAllowed(
	remoteAddress: string | null | undefined,
	allowLan: boolean,
): boolean {
	if (!remoteAddress) return false;
	const raw = remoteAddress.trim();
	if (!raw) return false;

	const ipv4 = unwrapIpv4(raw);
	if (ipv4) {
		if (ipv4[0] === 127) return true;
		if (!allowLan) return false;
		if (ipv4[0] === 10) return true;
		if (ipv4[0] === 172 && ipv4[1] >= 16 && ipv4[1] <= 31) return true;
		if (ipv4[0] === 192 && ipv4[1] === 168) return true;
		if (ipv4[0] === 100 && ipv4[1] >= 64 && ipv4[1] <= 127) return true;
		return false;
	}

	const ipv6 = parseIpv6(raw);
	if (!ipv6) return false;
	// ::1
	if (ipv6.every((byte, i) => (i === 15 ? byte === 1 : byte === 0))) {
		return true;
	}
	if (!allowLan) return false;
	if ((ipv6[0] & 0xfe) === 0xfc) return true; // fc00::/7
	if (ipv6[0] === 0xfe && (ipv6[1] & 0xc0) === 0x80) return true; // fe80::/10
	return false;
}

/**
 * Return the IPv4 address as four octets, unwrapping IPv4-mapped IPv6
 * (`::ffff:a.b.c.d` or its hex form `::ffff:aabb:ccdd`). Null otherwise.
 */
function unwrapIpv4(input: string): [number, number, number, number] | null {
	const dotted = parseIpv4(input);
	if (dotted) return dotted;

	// Dotted IPv4 embedded in IPv6 must be matched before parseIpv6, which
	// would otherwise read the decimal octets as hexadecimal groups.
	const mappedDotted =
		/^(?:::ffff:|0:0:0:0:0:ffff:)(\d+\.\d+\.\d+\.\d+)$/i.exec(input);
	if (mappedDotted) return parseIpv4(mappedDotted[1]);

	const bytes = parseIpv6(input);
	if (!bytes) return null;
	if (
		bytes.slice(0, 10).every((byte) => byte === 0) &&
		bytes[10] === 0xff &&
		bytes[11] === 0xff
	) {
		return [bytes[12], bytes[13], bytes[14], bytes[15]];
	}
	return null;
}

/** Numeric IPv4 parse; returns null for anything that is not 4 decimal octets. */
function parseIpv4(input: string): [number, number, number, number] | null {
	const parts = input.split(".");
	if (parts.length !== 4) return null;
	const octets: number[] = [];
	for (const part of parts) {
		if (!/^\d{1,3}$/.test(part)) return null;
		const value = Number(part);
		if (value > 255) return null;
		octets.push(value);
	}
	return [octets[0], octets[1], octets[2], octets[3]];
}

/** Numeric IPv6 parse to 16 bytes; returns null on malformed input. */
function parseIpv6(input: string): number[] | null {
	let text = input;
	const zone = text.indexOf("%");
	if (zone !== -1) text = text.slice(0, zone);
	if (text.includes(".")) return null;

	const doubleColon = text.indexOf("::");
	if (doubleColon !== -1 && text.indexOf("::", doubleColon + 1) !== -1) {
		return null;
	}

	let head: string[] = [];
	let tail: string[] = [];
	if (doubleColon === -1) {
		head = text.split(":");
	} else {
		const before = text.slice(0, doubleColon);
		const after = text.slice(doubleColon + 2);
		head = before ? before.split(":") : [];
		tail = after ? after.split(":") : [];
	}

	const groups = [...head, ...tail];
	if (groups.some((group) => !/^[0-9a-fA-F]{1,4}$/.test(group))) return null;

	const missing = 8 - groups.length;
	if (doubleColon === -1 ? missing !== 0 : missing < 1) return null;

	const words = [
		...head.map((group) => Number.parseInt(group, 16)),
		...new Array<number>(missing).fill(0),
		...tail.map((group) => Number.parseInt(group, 16)),
	];
	const bytes: number[] = [];
	for (const word of words) bytes.push(word >> 8, word & 0xff);
	return bytes;
}
