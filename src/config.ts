// Settings, read from `orca.settings` and clamped to the ranges the manifest declares.

/**
 * One Allowed peers entry. A device chooses its own host name, so host names are never used.
 * - `id`: a Tailscale stable node id (`id:<id>`, or the `n…CNTRL` form), matched exactly. The
 *   only kind that vouches for a machine whoever owns it.
 * - `fqdn`: a full MagicDNS name, matched against the node's control-plane name.
 * - `label`: a MagicDNS label (`host-b`), matched only against machines of this tailnet.
 * Names narrow the candidates; the ownership and tag rules still apply to them.
 */
export type PeerSelector = { kind: 'id' | 'fqdn' | 'label'; value: string }

export type PluginConfig = {
	enabled: boolean
	autoApprove: boolean
	requireSameUser: boolean
	/** Lowercase, each starting `tag:`. */
	allowedTags: string[]
	allowedPeers: PeerSelector[]
	allowSharedNodes: boolean
	/** List and probe phones and TVs (Tailscale OS iOS, Android, tvOS); off by default. */
	includeMobileNodes: boolean
	orcaPort: number
	beaconPort: number
	scanIntervalSeconds: number
	probeTimeoutMs: number
	useMagicDns: boolean
	notifications: boolean
	tailscalePath: string
	orcaCliPath: string
}

export const DEFAULT_CONFIG: PluginConfig = {
	enabled: true,
	autoApprove: false,
	requireSameUser: true,
	allowedTags: [],
	allowedPeers: [],
	allowSharedNodes: false,
	includeMobileNodes: false,
	orcaPort: 6768,
	beaconPort: 6767,
	scanIntervalSeconds: 60,
	probeTimeoutMs: 1500,
	useMagicDns: true,
	notifications: true,
	tailscalePath: '',
	orcaCliPath: ''
}

function bool(value: unknown, fallback: boolean): boolean {
	return typeof value === 'boolean' ? value : fallback
}

function int(value: unknown, fallback: number, min: number, max: number): number {
	if (typeof value !== 'number' || !Number.isFinite(value)) {
		return fallback
	}
	return Math.min(max, Math.max(min, Math.round(value)))
}

function str(value: unknown): string {
	return typeof value === 'string' ? value.trim() : ''
}

/** Split a comma, space or newline separated list; trimmed, lowercased, without duplicates. */
export function parseList(value: unknown): string[] {
	if (typeof value !== 'string') {
		return []
	}
	const items = value
		.split(/[\s,;]+/)
		.map((item) => item.trim().toLowerCase())
		.filter((item) => item.length > 0)
	return [...new Set(items)]
}

/** Tags are written `tag:name`; accept a bare `name` too. */
export function parseTags(value: unknown): string[] {
	return [...new Set(parseList(value).map((tag) => (tag.startsWith('tag:') ? tag : `tag:${tag}`)))]
}

/** Tailscale's stable node ids look like `nAbC123…CNTRL`; case matters. */
const STABLE_ID_RE = /^n[0-9A-Za-z]{3,}CNTRL$/

/** Parse Allowed peers into typed selectors; ids keep their case, names are lowercased. */
export function parseSelectors(value: unknown): PeerSelector[] {
	if (typeof value !== 'string') {
		return []
	}
	const out: PeerSelector[] = []
	const seen = new Set<string>()
	for (const raw of value.split(/[\s,;]+/)) {
		const entry = raw.trim()
		if (!entry) {
			continue
		}
		let selector: PeerSelector
		if (/^id:/i.test(entry)) {
			const id = entry.slice(3).trim()
			if (!id) {
				continue
			}
			selector = { kind: 'id', value: id }
		} else if (STABLE_ID_RE.test(entry)) {
			selector = { kind: 'id', value: entry }
		} else {
			const name = entry.toLowerCase().replace(/\.$/, '')
			selector = name.includes('.') ? { kind: 'fqdn', value: name } : { kind: 'label', value: name }
		}
		const key = `${selector.kind}:${selector.value}`
		if (!seen.has(key)) {
			seen.add(key)
			out.push(selector)
		}
	}
	return out
}

export function selectorText(selector: PeerSelector): string {
	return selector.kind === 'id' ? `id:${selector.value}` : selector.value
}

export function parseConfig(raw: Record<string, unknown> | null | undefined): PluginConfig {
	const r = raw ?? {}
	const d = DEFAULT_CONFIG
	return {
		enabled: bool(r.enabled, d.enabled),
		autoApprove: bool(r.autoApprove, d.autoApprove),
		requireSameUser: bool(r.requireSameUser, d.requireSameUser),
		allowedTags: parseTags(r.allowedTags),
		allowedPeers: parseSelectors(r.allowedPeers),
		allowSharedNodes: bool(r.allowSharedNodes, d.allowSharedNodes),
		includeMobileNodes: bool(r.includeMobileNodes, d.includeMobileNodes),
		orcaPort: int(r.orcaPort, d.orcaPort, 1, 65535),
		beaconPort: int(r.beaconPort, d.beaconPort, 1024, 65535),
		scanIntervalSeconds: int(r.scanIntervalSeconds, d.scanIntervalSeconds, 15, 3600),
		probeTimeoutMs: int(r.probeTimeoutMs, d.probeTimeoutMs, 200, 10_000),
		useMagicDns: bool(r.useMagicDns, d.useMagicDns),
		notifications: bool(r.notifications, d.notifications),
		tailscalePath: str(r.tailscalePath),
		orcaCliPath: str(r.orcaCliPath)
	}
}

/** One line for the panel: who this machine trusts. */
export function describeTrust(config: PluginConfig): string {
	const parts: string[] = []
	if (config.allowedPeers.length > 0) {
		parts.push(`only ${config.allowedPeers.map(selectorText).join(', ')}`)
	}
	if (config.requireSameUser) {
		parts.push(
			config.allowedTags.length > 0
				? `machines of your Tailscale user or tagged ${config.allowedTags.join(', ')}`
				: 'machines of your Tailscale user'
		)
	} else {
		parts.push('any machine in this tailnet')
	}
	if (config.allowSharedNodes) {
		parts.push('machines from other tailnets included')
	}
	return `Trusts ${parts.join('; ')}.`
}
