// Reads the local Tailscale CLI: `tailscale status --json` for the peers and `tailscale whois
// --json <ip>` to learn which node a connection came from.
import { existsSync } from 'node:fs'
import { posix, win32 } from 'node:path'
import type { CommandResult, CommandRunner } from './exec.ts'
import { parseJsonOutput } from './exec.ts'
import { firstLabel, normalizeHost } from './net-util.ts'
import type { TailscaleDiagnostics } from './protocol.ts'
import { safeMessage } from './secrets.ts'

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

/**
 * A phone, tablet or TV: Tailscale reports their OS as iOS (iPads too), android or tvOS. Orca
 * does not run there, so they are left out unless the Include phones and TVs setting is on.
 */
export function isMobileNode(node: Pick<TailnetNode, 'os'>): boolean {
	return node.os !== null && /^(ios|ipados|android|tvos)$/i.test(node.os)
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

/** The CLI inside the macOS app (Standalone and Mac App Store variants). */
export const MAC_APP_CLI = '/Applications/Tailscale.app/Contents/MacOS/Tailscale'

/**
 * Where the Tailscale CLI may be, most preferred first. On macOS
 * (https://tailscale.com/kb/1065/macos-variants):
 * - the Standalone app's "CLI integration" (Settings) installs a launcher at
 *   /usr/local/bin/tailscale; Homebrew's open source variant installs /opt/homebrew/bin/tailscale
 *   (or /usr/local/bin/tailscale on Intel Macs);
 * - otherwise the CLI is the app's own executable, which acts as the CLI only when it is told to
 *   (see tailscaleEnv).
 * A launcher or Homebrew CLI therefore comes first. Orca started from the Dock has a PATH with
 * neither directory, so these places are checked directly.
 */
export function tailscaleCandidates(platform: NodeJS.Platform, env: NodeJS.ProcessEnv = {}): string[] {
	if (platform === 'win32') {
		const roots = [env.ProgramFiles, env.ProgramW6432, 'C:\\Program Files'].filter((r): r is string => !!r)
		return roots.map((root) => win32.join(root, 'Tailscale', 'tailscale.exe'))
	}
	if (platform === 'darwin') {
		return [
			'/usr/local/bin/tailscale',
			'/opt/homebrew/bin/tailscale',
			MAC_APP_CLI,
			...(env.HOME ? [posix.join(env.HOME, 'Applications', 'Tailscale.app', 'Contents', 'MacOS', 'Tailscale')] : [])
		]
	}
	return ['/usr/bin/tailscale', '/usr/sbin/tailscale', '/usr/local/bin/tailscale']
}

/**
 * The configured path, else the first known install location that exists, else `tailscale` from
 * PATH. On macOS a configured path to the app itself (…/Tailscale.app) means the CLI inside it.
 */
export function resolveTailscaleBinary(options: TailscaleBinaryOptions): string {
	const configured = options.configured.trim()
	if (configured) {
		if (options.platform === 'darwin' && /\.app\/*$/i.test(configured)) {
			return posix.join(configured.replace(/\/+$/, ''), 'Contents', 'MacOS', 'Tailscale')
		}
		return configured
	}
	const exists = options.exists ?? existsSync
	for (const candidate of tailscaleCandidates(options.platform, options.env ?? {})) {
		if (exists(candidate)) {
			return candidate
		}
	}
	return 'tailscale'
}

/** Directories a Tailscale CLI or its helpers may live in, added to PATH when missing. */
const UNIX_PATH_DIRS = ['/usr/local/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin']
const MAC_PATH_DIRS = ['/usr/local/bin', '/opt/homebrew/bin', '/usr/bin', '/bin', '/usr/sbin', '/sbin']

/**
 * The environment to run the Tailscale CLI with: this process's own, plus what a GUI-launched
 * Orca lacks. Started from the Dock, Orca (and so this worker) has a bare launchd environment:
 * PATH without /usr/local/bin or Homebrew, and none of the shell variables (SHLVL, TERM,
 * TERM_PROGRAM, PS1) that the macOS app's executable checks to decide whether to act as the CLI
 * or start as the app. Without them it starts as the app, prints nothing and exits. Tailscale's
 * documented fix for scripts is TAILSCALE_BE_CLI=1 (https://tailscale.com/kb/1080/cli); a
 * launcher or Homebrew CLI ignores it. HOME, USER and LOGNAME are filled in if they are missing.
 */
export function tailscaleEnv(
	base: NodeJS.ProcessEnv,
	platform: NodeJS.Platform,
	user: { home: string; name: string } | null = null
): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = { ...base }
	if (platform === 'win32') {
		return env
	}
	const path = (env.PATH ?? '').split(':').filter((dir) => dir.length > 0)
	for (const dir of platform === 'darwin' ? MAC_PATH_DIRS : UNIX_PATH_DIRS) {
		if (!path.includes(dir)) {
			path.push(dir)
		}
	}
	env.PATH = path.join(':')
	if (user) {
		env.HOME ||= user.home
		env.USER ||= user.name
		env.LOGNAME ||= user.name
	}
	if (platform === 'darwin') {
		env.TAILSCALE_BE_CLI = '1'
	}
	return env
}

export type TailscaleClient = {
	status(): Promise<TailnetStatus>
	whois(ip: string): Promise<WhoIs | null>
}

export class TailscaleError extends Error {
	/** `stopped`: the Tailscale service is not running on this machine. */
	readonly kind: 'missing' | 'stopped' | 'failed'
	/** What was run and what came back, when the error comes from running the CLI. */
	readonly diagnostics: TailscaleDiagnostics | null
	constructor(kind: 'missing' | 'stopped' | 'failed', message: string, diagnostics: TailscaleDiagnostics | null = null) {
		super(message)
		this.kind = kind
		this.diagnostics = diagnostics
	}
}

/** Longest excerpt of each output stream kept for diagnostics. */
const EXCERPT_CHARS = 300
/** `status --json` lists every peer; a large tailnet prints megabytes. */
const STATUS_MAX_BUFFER = 32 * 1024 * 1024

/** The start of a command's output, on one line, with anything token-like redacted. */
export function outputExcerpt(text: string, max = EXCERPT_CHARS): string {
	return text.trim() ? safeMessage(text, max) : ''
}

/** What running `binary args` looked like, for the panel and the log. */
export function diagnose(binary: string, args: readonly string[], res: CommandResult): TailscaleDiagnostics {
	const errno = res.errno ?? null
	return {
		binary,
		args: [...args],
		exitCode: res.code,
		signal: res.signal ?? null,
		error: res.timedOut ? 'timed out' : errno === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER' ? 'too much output' : errno,
		stderr: outputExcerpt(res.stderr),
		stdout: outputExcerpt(res.stdout)
	}
}

/** "exit code 1", "ended by SIGKILL", "EACCES". */
export function describeExit(d: Pick<TailscaleDiagnostics, 'exitCode' | 'signal' | 'error'>): string {
	if (d.signal) {
		return `ended by ${d.signal}`
	}
	if (d.exitCode !== null) {
		return `exit code ${d.exitCode}`
	}
	return d.error ?? 'no exit code'
}

/** One line summing up diagnostics, for the log. */
export function describeDiagnostics(d: TailscaleDiagnostics): string {
	const parts = [`ran ${[d.binary, ...d.args].join(' ')}`, describeExit(d)]
	if (d.error && d.error !== describeExit(d)) {
		parts.push(d.error)
	}
	parts.push(d.stderr ? `stderr: ${d.stderr}` : 'no stderr')
	parts.push(d.stdout ? `stdout: ${d.stdout}` : 'no stdout')
	return parts.join('; ')
}

const STOPPED_RE = /not (appear to be )?running|failed to connect|connection refused|no such file|is tailscaled running/i

export function createTailscaleClient(
	binary: string,
	run: CommandRunner,
	options: { timeoutMs?: number; env?: NodeJS.ProcessEnv } = {}
): TailscaleClient {
	const timeoutMs = options.timeoutMs ?? 8000
	const env = options.env
	const isPath = binary.includes('/') || binary.includes('\\')
	return {
		async status() {
			const args = ['status', '--json']
			const res = await run(binary, args, { timeoutMs, maxBuffer: STATUS_MAX_BUFFER, ...(env ? { env } : {}) })
			const diagnostics = diagnose(binary, args, res)
			if (res.notFound) {
				throw new TailscaleError(
					'missing',
					res.errno === 'EACCES'
						? `${binary} cannot be run (permission denied). Set the Tailscale CLI path in this plugin's settings.`
						: isPath
							? `The tailscale command was not found at ${binary}. Install Tailscale or set its path in this plugin's settings.`
							: "The tailscale command was not found. Install Tailscale or set its path in this plugin's settings.",
					diagnostics
				)
			}
			if (res.timedOut) {
				throw new TailscaleError('failed', `tailscale status did not answer within ${Math.round(timeoutMs / 1000)} s.`, diagnostics)
			}
			if (diagnostics.error === 'too much output') {
				throw new TailscaleError('failed', 'tailscale status printed more than this plugin reads (32 MB).', diagnostics)
			}
			// `status --json` prints JSON even when the backend is stopped (and may exit non-zero).
			const json = parseJsonOutput(res.stdout)
			if (!json) {
				if (STOPPED_RE.test(res.stderr)) {
					throw new TailscaleError('stopped', 'Tailscale is not running on this machine.', diagnostics)
				}
				const said = diagnostics.stderr || diagnostics.stdout
				const silentApp = !said && /\/Contents\/MacOS\/Tailscale$/.test(binary)
				throw new TailscaleError(
					'failed',
					`tailscale status failed (${describeExit(diagnostics)}): ${said ? safeMessage(said, 160) : 'it printed nothing'}.` +
						(silentApp
							? ' The Tailscale app may have started as the app instead of its command line; installing the CLI from Tailscale\'s Settings (CLI integration), or setting the Tailscale CLI path, avoids that.'
							: ''),
					diagnostics
				)
			}
			return parseStatus(json)
		},
		async whois(ip) {
			const res = await run(binary, ['whois', '--json', ip], { timeoutMs, ...(env ? { env } : {}) })
			if (!res.ok) {
				return null
			}
			return parseWhois(parseJsonOutput(res.stdout))
		}
	}
}
