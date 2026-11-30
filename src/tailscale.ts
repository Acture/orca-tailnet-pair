// Reads the local Tailscale CLI: `tailscale status --json` for the peers and `tailscale whois
// --json <ip>` to learn which node a connection came from.
import { existsSync } from 'node:fs'
import { win32 } from 'node:path'
import type { CommandRunner } from './exec.ts'
import { parseJsonOutput } from './exec.ts'
import { firstLabel, normalizeHost } from './net-util.ts'

/**
 * Whether a node belongs to this tailnet. Only `member` is a machine of this tailnet:
 * - `shared-in`: shared into this tailnet from another one; its MagicDNS name sits under that
 *   other tailnet's domain;
 * - `sharee`: a machine of someone this tailnet shared a machine with (Tailscale's ShareeNode),
 *   present only because it may connect to that shared machine;
 * - `unknown`: membership cannot be established (no tailnet domain, or no MagicDNS name), so it is
 *   treated as foreign.
 */
export type Membership = 'member' | 'shared-in' | 'sharee' | 'unknown'

export type TailnetNode = {
	/** Stable node id, the same in `status` (ID) and `whois` (Node.StableID). */
	id: string
	/** Reported by the device itself: not unique and never used to identify it. */
	hostName: string
	/** MagicDNS name without the trailing dot, assigned by the control plane; or null. */
	dnsName: string | null
	/** Display name: the MagicDNS label, else the host name. */
	name: string
	os: string | null
	userId: number | null
	ips: string[]
	tags: string[]
	online: boolean
	/** Epoch ms, or null for Tailscale's zero time. */
	lastSeen: number | null
	membership: Membership
	/** A Mullvad exit node offered by the Mullvad add-on. */
	mullvad: boolean
	/** Its node key expired; it cannot connect until re-authenticated. */
	expired: boolean
}

export type TailnetStatus = {
	backendState: string
	/** BackendState is Running and this machine has a Tailscale address. */
	running: boolean
	self: TailnetNode | null
	magicDnsEnabled: boolean
	/** This tailnet's own domain, such as tail0000.ts.net; null when it cannot be read. */
	magicDnsSuffix: string | null
	peers: TailnetNode[]
}

export type WhoIs = {
	nodeId: string
	userId: number | null
	tags: string[]
}

function asRecord(value: unknown): Record<string, unknown> | null {
	return value && typeof value === 'object' && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: null
}

function asString(value: unknown): string {
	return typeof value === 'string' ? value : ''
}

function asStrings(value: unknown): string[] {
	return Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : []
}

function asNumber(value: unknown): number | null {
	return typeof value === 'number' && Number.isFinite(value) ? value : null
}

/** Tailscale writes Go's zero time (year 1) for "never". */
function parseTime(value: unknown): number | null {
	if (typeof value !== 'string' || value.length === 0) {
		return null
	}
	const ms = Date.parse(value)
	if (!Number.isFinite(ms) || ms <= 0) {
		return null
	}
	return ms
}

/**
 * Membership from Tailscale's own metadata. A node of this tailnet has a MagicDNS name directly
 * under this tailnet's domain; anything else, or anything that cannot be told, is foreign.
 */
export function classifyMembership(raw: Record<string, unknown>, dnsName: string | null, suffix: string | null): Membership {
	if (raw.ShareeNode === true) {
		return 'sharee'
	}
	if (!suffix || !dnsName) {
		return 'unknown'
	}
	const tail = `.${suffix}`
	if (!dnsName.endsWith(tail)) {
		return 'shared-in'
	}
	// Exactly one label above the domain: host.tail0000.ts.net, not a.b.tail0000.ts.net.
	const label = dnsName.slice(0, -tail.length)
	return label.length > 0 && !label.includes('.') ? 'member' : 'unknown'
}

export function parseNode(raw: unknown, suffix: string | null = null): TailnetNode | null {
	const r = asRecord(raw)
	if (!r) {
		return null
	}
	const id = asString(r.ID)
	if (!id) {
		return null
	}
	const hostName = asString(r.HostName)
	const dns = normalizeHost(asString(r.DNSName))
	const dnsName = dns.length > 0 ? dns : null
	const name = dnsName ? firstLabel(dnsName) : hostName.toLowerCase() || id
	return {
		id,
		hostName,
		dnsName,
		name,
		os: asString(r.OS) || null,
		userId: asNumber(r.UserID),
		ips: asStrings(r.TailscaleIPs).map((ip) => normalizeHost(ip)),
		tags: asStrings(r.Tags).map((t) => t.toLowerCase()),
		online: r.Online === true,
		lastSeen: parseTime(r.LastSeen),
		membership: classifyMembership(r, dnsName, suffix),
		mullvad: dnsName !== null && /\.mullvad\.ts\.net$/.test(dnsName),
		expired: r.Expired === true
	}
}

/** This tailnet's domain: what Tailscale reports, else the part of this machine's name after its label. */
function tailnetSuffix(r: Record<string, unknown>): string | null {
	const tailnet = asRecord(r.CurrentTailnet)
	const reported = normalizeHost(asString(tailnet?.MagicDNSSuffix) || asString(r.MagicDNSSuffix))
	if (reported.length > 0) {
		return reported
	}
	const selfName = normalizeHost(asString(asRecord(r.Self)?.DNSName))
	const dot = selfName.indexOf('.')
	return dot > 0 && dot < selfName.length - 1 ? selfName.slice(dot + 1) : null
}

export function parseStatus(json: unknown): TailnetStatus {
	const r = asRecord(json) ?? {}
	const backendState = asString(r.BackendState) || 'Unknown'
	const suffix = tailnetSuffix(r)
	const parsedSelf = parseNode(r.Self, suffix)
	const self = parsedSelf ? { ...parsedSelf, membership: 'member' as const } : null
	const tailnet = asRecord(r.CurrentTailnet)
	const magicDnsEnabled =
		typeof tailnet?.MagicDNSEnabled === 'boolean' ? tailnet.MagicDNSEnabled : suffix !== null
	const peerMap = asRecord(r.Peer) ?? {}
	const peers: TailnetNode[] = []
	for (const raw of Object.values(peerMap)) {
		const peer = parseNode(raw, suffix)
		if (peer && peer.id !== self?.id) {
			peers.push(peer)
		}
	}
	peers.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id))
	return {
		backendState,
		running: backendState === 'Running' && (self?.ips.length ?? 0) > 0,
		self,
		magicDnsEnabled,
		magicDnsSuffix: suffix,
		peers
	}
}

export function parseWhois(json: unknown): WhoIs | null {
	const r = asRecord(json)
	const node = asRecord(r?.Node)
	if (!node) {
		return null
	}
	const nodeId = asString(node.StableID)
	if (!nodeId) {
		return null
	}
	const profile = asRecord(r?.UserProfile)
	return {
		nodeId,
		userId: asNumber(node.User) ?? asNumber(profile?.ID),
		tags: asStrings(node.Tags).map((t) => t.toLowerCase())
	}
}

export type TailscaleBinaryOptions = {
	configured: string
	platform: NodeJS.Platform
	exists?: (path: string) => boolean
	env?: NodeJS.ProcessEnv
}

/** The configured path, else a known install location, else `tailscale` from PATH. */
export function resolveTailscaleBinary(options: TailscaleBinaryOptions): string {
	if (options.configured) {
		return options.configured
	}
	const exists = options.exists ?? existsSync
	const env = options.env ?? {}
	const candidates: string[] = []
	if (options.platform === 'win32') {
		for (const root of [env.ProgramFiles, env.ProgramW6432, 'C:\\Program Files']) {
			if (root) {
				candidates.push(win32.join(root, 'Tailscale', 'tailscale.exe'))
			}
		}
	} else if (options.platform === 'darwin') {
		candidates.push(
			'/Applications/Tailscale.app/Contents/MacOS/Tailscale',
			'/opt/homebrew/bin/tailscale',
			'/usr/local/bin/tailscale'
		)
	} else {
		candidates.push('/usr/bin/tailscale', '/usr/sbin/tailscale', '/usr/local/bin/tailscale')
	}
	for (const candidate of candidates) {
		if (exists(candidate)) {
			return candidate
		}
	}
	return 'tailscale'
}

export type TailscaleClient = {
	status(): Promise<TailnetStatus>
	whois(ip: string): Promise<WhoIs | null>
}

export class TailscaleError extends Error {
	/** `stopped`: the Tailscale service is not running on this machine. */
	readonly kind: 'missing' | 'stopped' | 'failed'
	constructor(kind: 'missing' | 'stopped' | 'failed', message: string) {
		super(message)
		this.kind = kind
	}
}

export function createTailscaleClient(binary: string, run: CommandRunner, timeoutMs = 8000): TailscaleClient {
	return {
		async status() {
			const res = await run(binary, ['status', '--json'], { timeoutMs })
			if (res.notFound) {
				throw new TailscaleError(
					'missing',
					"The tailscale command was not found. Install Tailscale or set its path in this plugin's settings."
				)
			}
			if (res.timedOut) {
				throw new TailscaleError('failed', 'tailscale status timed out.')
			}
			// `status --json` prints JSON even when the backend is stopped (and may exit non-zero).
			const json = parseJsonOutput(res.stdout)
			if (!json) {
				const detail = res.stderr.trim().split('\n')[0] ?? ''
				if (/not (appear to be )?running|failed to connect|connection refused|no such file|is tailscaled running/i.test(res.stderr)) {
					throw new TailscaleError('stopped', 'Tailscale is not running on this machine.')
				}
				throw new TailscaleError(
					'failed',
					detail ? `tailscale status failed: ${detail}` : 'tailscale status failed.'
				)
			}
			return parseStatus(json)
		},
		async whois(ip) {
			const res = await run(binary, ['whois', '--json', ip], { timeoutMs })
			if (!res.ok) {
				return null
			}
			return parseWhois(parseJsonOutput(res.stdout))
		}
	}
}
