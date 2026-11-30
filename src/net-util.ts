// Pure helpers for hosts and addresses. No I/O.

/** Lowercase, drop IPv6 brackets, a zone id and a trailing dot. */
export function normalizeHost(host: string): string {
	let h = host.trim().toLowerCase()
	if (h.startsWith('[') && h.endsWith(']')) {
		h = h.slice(1, -1)
	}
	const zone = h.indexOf('%')
	if (zone !== -1 && h.includes(':')) {
		h = h.slice(0, zone)
	}
	if (h.endsWith('.')) {
		h = h.slice(0, -1)
	}
	return h
}

/** A socket's remote address, with an IPv4-mapped IPv6 prefix removed. */
export function normalizeRemoteAddress(address: string | undefined | null): string {
	if (!address) {
		return ''
	}
	const h = normalizeHost(address)
	return h.startsWith('::ffff:') && h.includes('.') ? h.slice('::ffff:'.length) : h
}

function parseIPv4(ip: string): number[] | null {
	const parts = ip.split('.')
	if (parts.length !== 4) {
		return null
	}
	const out: number[] = []
	for (const part of parts) {
		if (!/^\d{1,3}$/.test(part)) {
			return null
		}
		const n = Number(part)
		if (n > 255) {
			return null
		}
		out.push(n)
	}
	return out
}

export function isIPv4Literal(host: string): boolean {
	return parseIPv4(host) !== null
}

export function isIPv6Literal(host: string): boolean {
	return host.includes(':') && /^[0-9a-f:.]+$/i.test(host)
}

export function isIpLiteral(host: string): boolean {
	return isIPv4Literal(host) || isIPv6Literal(host)
}

/** Tailscale node addresses: 100.64.0.0/10 and fd7a:115c:a1e0::/48. */
export function isTailscaleIp(address: string): boolean {
	const host = normalizeRemoteAddress(address)
	const v4 = parseIPv4(host)
	if (v4) {
		return v4[0] === 100 && v4[1] >= 64 && v4[1] <= 127
	}
	return isIPv6Literal(host) && /^fd7a:115c:a1e0:/i.test(host)
}

export function isLoopback(host: string): boolean {
	const h = normalizeRemoteAddress(host)
	return h === 'localhost' || h === '::1' || h.startsWith('127.')
}

/** True for a MagicDNS name such as host-b.tail0000.ts.net. */
export function isMagicDnsName(host: string): boolean {
	return /\.ts\.net$/i.test(normalizeHost(host))
}

/** The first DNS label: `host-b` for `host-b.tail0000.ts.net`. */
export function firstLabel(name: string): string {
	const h = normalizeHost(name)
	const dot = h.indexOf('.')
	return dot === -1 ? h : h.slice(0, dot)
}

/** The host of a ws:// or wss:// endpoint, normalized; null when it does not parse. */
export function endpointHost(endpoint: string): string | null {
	try {
		const url = new URL(endpoint)
		if (url.protocol !== 'ws:' && url.protocol !== 'wss:') {
			return null
		}
		return url.hostname ? normalizeHost(url.hostname) : null
	} catch {
		return null
	}
}

/** Dial form of a host: IPv6 literals in brackets. */
export function hostForUrl(host: string): string {
	return isIPv6Literal(host) ? `[${host}]` : host
}
