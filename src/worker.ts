// The plugin's worker. It runs in the background while the plugin is enabled (it has a status
// bar item) and never blocks Orca: every request from the panel answers from memory, and all
// network and CLI work happens in one background queue with timeouts.
//
// Each scan:
//   1. `tailscale status --json`: this machine and its peers.
//   2. Listen for peers on the beacon (this machine's Tailscale addresses only).
//   3. `orca environment list --json`: what this Orca already has saved.
//   4. Probe each trusted, online peer: MagicDNS resolution, the Orca port, the beacon hello.
//   5. Match saved environments to peers; work out each peer's status.
//   6. For each approved peer that runs this plugin and is not saved yet: ask its beacon for an
//      access link and save it with `orca environment add`.
// The peer does the same in its own scans, so both directions get paired.
import { userInfo } from 'node:os'
import type { JsonValue } from 'orca/host'
import type { OrcaWorkerApi } from 'orca/worker'
import {
	BUSY_RETRY_MS,
	createBeaconHandler,
	MINT_MIN_INTERVAL_MS,
	startBeacon as realStartBeacon,
	type BeaconCaller,
	type BeaconListener
} from './beacon.ts'
import { describeTrust, parseConfig, type PluginConfig } from './config.ts'
import {
	isSavedHereMatch,
	keyVerified,
	matchEnvironments,
	uniqueEnvironmentName,
	type EnvMatch
} from './environments.ts'
import { runCommand, type CommandRunner } from './exec.ts'
import { isIPv4Literal, normalizeHost } from './net-util.ts'
import {
	createOrcaCli,
	OrcaCliError,
	resolveOrcaBinary,
	type OrcaCli,
	type OrcaEnvironment
} from './orca-cli.ts'
import {
	fetchHello as realFetchHello,
	probeTcp as realProbeTcp,
	requestLink as realRequestLink,
	resolvesTo as realResolvesTo,
	type HelloResult
} from './probe.ts'
import { PLUGIN_VERSION, type PeerView, type TailnetSnapshot } from './protocol.ts'
import {
	backoffMs,
	buildPeerViews,
	countPeers,
	needsRepair,
	newRuntime,
	pairCandidates,
	statusBarProps,
	type PeerRuntime,
	type ProbeInfo,
	type ReconcileInput
} from './reconcile.ts'
import { checkPeerLink, safeMessage, summarizeLink } from './secrets.ts'
import {
	approve,
	dropExpiredRequests,
	emptyState,
	forgetKnownAs,
	forgetPairing,
	ignore,
	noteRequest,
	parseState,
	recordKnownAs,
	recordPairing,
	rememberAddresses,
	STATE_KEY,
	stateKey,
	unignore,
	type PersistedState
} from './state.ts'
import {
	createTailscaleClient,
	describeDiagnostics,
	resolveTailscaleBinary,
	isMobileNode,
	TailscaleError,
	tailscaleEnv,
	type TailnetNode,
	type TailnetStatus,
	type TailscaleClient,
	type WhoIs
} from './tailscale.ts'
import { decideTrust } from './trust.ts'

/** How long a peer may take to mint a link (it runs `orca pair`). */
const LINK_TIMEOUT_MS = 30_000
const RUNTIME_ID_REFRESH_MS = 5 * 60 * 1000
const STATUS_FRESH_MS = 30_000
/** Safe to cache: identify() also checks the address against a status at most 30 s old. */
const WHOIS_CACHE_MS = 5 * 60 * 1000
const PERSIST_DELAY_MS = 500
/** Open panels get the finished scan at least this often, so "Last scan" stays current. */
const SCAN_POST_REFRESH_MS = 2 * 60 * 1000
const PEER_SCAN_DELAY_MS = 2_000
const PROBE_CONCURRENCY = 6
/** `tailscale whois` processes the beacon may run at once (lookups per address are shared). */
const WHOIS_CONCURRENCY = 2
/** How long deactivation waits for work in flight to notice it is over. */
const CLEANUP_WAIT_MS = 5_000
const DAY_MS = 24 * 60 * 60 * 1000
/**
 * A peer that is busy, or gives out one link every few seconds, is asked once more when the wait
 * it names is at most this long; a repair needs a second link within seconds of the first.
 */
const RETRY_WAIT_MAX_MS = 15_000
/** Added to the wait a peer names, so the next request lands after its limit has lifted. */
const RETRY_MARGIN_MS = 250

/** "about 6 seconds", "about 40 minutes". */
function aboutWait(ms: number): string {
	const seconds = Math.max(1, Math.ceil(ms / 1000))
	if (seconds < 90) {
		return `about ${seconds} second${seconds === 1 ? '' : 's'}`
	}
	return `about ${Math.ceil(seconds / 60)} minutes`
}

/** Delay before binding a pairing address again after `failures` failed binds: 30 s doubling to 10 min. */
export function bindBackoffMs(failures: number): number {
	return Math.min(10 * 60 * 1000, 30_000 * 2 ** Math.max(0, failures - 1))
}

/** What the person confirmed when they pressed Confirm repair. */
type RepairRequest = { peerId: string; envId: string; endpoint: string }

export type WorkerDeps = {
	platform?: NodeJS.Platform
	env?: NodeJS.ProcessEnv
	execPath?: string
	resourcesPath?: string
	now?: () => number
	/** Tests: the Tailscale client for `binary`, given the environment the real one would run it with. */
	tailscale?: (binary: string, env: NodeJS.ProcessEnv) => TailscaleClient
	/** Tests: runs the CLIs (Tailscale and Orca) instead of real processes. */
	run?: CommandRunner
	orcaCli?: (binary: string) => OrcaCli
	probeTcp?: typeof realProbeTcp
	resolvesTo?: typeof realResolvesTo
	fetchHello?: typeof realFetchHello
	requestLink?: typeof realRequestLink
	startBeacon?: typeof realStartBeacon
	/** No interval timer: tests drive scans themselves. */
	disableTimers?: boolean
	/** Tests only: the interval in milliseconds instead of the setting. */
	intervalMs?: number
	/**
	 * Do no background work at all: no scans, beacon or CLI calls. Defaults to on under
	 * `orca plugin test` and `orca plugin check` (ORCA_PLUGIN_TEST_ROOT), which mount the worker
	 * on this machine and must never mint a real access link.
	 */
	inert?: boolean
	/** Called each time a scan or an action settles (tests). */
	onSettled?: (snapshot: TailnetSnapshot) => void
	/** Tests only: let the beacon answer callers on 127.0.0.1. */
	allowNonTailnetBeaconCallers?: boolean
	/** Tests only: how long deactivation waits for work in flight (default 5 s). */
	cleanupWaitMs?: number
	/** Tests only: how to wait before asking a busy or rate-limiting peer again (default: a timer). */
	delay?: (ms: number) => Promise<void>
}

type HostRequestError = Error & { code: string }

function requestError(code: 'invalid_params' | 'conflict', message: string): HostRequestError {
	return Object.assign(new Error(message), { code })
}

function unrefTimer(handle: unknown): void {
	;(handle as { unref?: () => void } | null)?.unref?.()
}

async function mapLimit<T>(items: readonly T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
	let next = 0
	const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
		while (next < items.length) {
			const item = items[next++]
			await fn(item)
		}
	})
	await Promise.all(workers)
}

/**
 * The part of a snapshot worth re-posting. Timestamps, latency jitter and the transient
 * `scanning` flag are left out, so a background scan that finds nothing new posts nothing; a scan
 * the person asked for posts anyway.
 */
export function snapshotKey(snapshot: TailnetSnapshot): string {
	return JSON.stringify({
		...snapshot,
		scanning: false,
		scannedAt: null,
		peers: snapshot.peers.map((p) => ({ ...p, latencyMs: null }))
	})
}

function initialSnapshot(config: PluginConfig, inert: boolean): TailnetSnapshot {
	return {
		version: PLUGIN_VERSION,
		enabled: config.enabled,
		scanning: false,
		scannedAt: null,
		tailscale: {
			state: 'unknown',
			message: inert ? 'Background scanning is off in this test run.' : 'Waiting for the first scan.',
			selfName: null,
			selfDnsName: null,
			magicDns: false,
			cli: null,
			diagnostics: null
		},
		orcaCli: { ok: null, message: 'Not checked yet.' },
		beacon: { listening: false, port: config.beaconPort, addresses: [], message: 'Not listening yet.' },
		autoApprove: config.autoApprove,
		trustSummary: describeTrust(config),
		peers: [],
		counts: { peers: 0, orca: 0, paired: 0, needsApproval: 0, needsRepair: 0, waiting: 0, errors: 0 }
	}
}

let activeCleanup: (() => Promise<void>) | null = null

export function createWorkerActivator(deps: WorkerDeps = {}): (orca: OrcaWorkerApi) => void {
	return function activateWorker(orca: OrcaWorkerApi): void {
		// A reload starts a new activation; let the old one close its beacon before ours binds.
		const previous = activeCleanup?.() ?? Promise.resolve()
		activeCleanup = null

		const env = deps.env ?? process.env
		const platform = deps.platform ?? process.platform
		const now = deps.now ?? Date.now
		const inert = deps.inert ?? !!env.ORCA_PLUGIN_TEST_ROOT
		const probeTcp = deps.probeTcp ?? realProbeTcp
		const resolvesTo = deps.resolvesTo ?? realResolvesTo
		const fetchHello = deps.fetchHello ?? realFetchHello
		const requestLink = deps.requestLink ?? realRequestLink
		const startBeacon = deps.startBeacon ?? realStartBeacon
		const run = deps.run ?? runCommand

		let disposed = false
		let config: PluginConfig = parseConfig({})
		let state: PersistedState = emptyState()
		let lastPersistedKey: string | null = null
		let persistTimer: ReturnType<typeof setTimeout> | null = null

		let status: TailnetStatus | null = null
		let statusAt = 0
		let tsState: TailnetSnapshot['tailscale'] = initialSnapshot(config, inert).tailscale
		let orcaCliState: TailnetSnapshot['orcaCli'] = { ok: null, message: 'Not checked yet.' }
		let environments: OrcaEnvironment[] = []
		let environmentsOk = false
		let probes = new Map<string, ProbeInfo>()
		let matches = new Map<string, EnvMatch>()
		const runtimeIds: Record<string, string> = {}
		const runtime = new Map<string, PeerRuntime>()
		/** Names to reuse when a repair removed an environment but could not save the new one. */
		const preferredNames = new Map<string, string>()

		/** One listener per Tailscale address, so a failed address can be retried on its own. */
		const listeners = new Map<string, BeaconListener>()
		let listenPort = 0
		const bindRetry = new Map<string, { failures: number; retryAt: number; error: string }>()
		let beaconState: TailnetSnapshot['beacon'] = initialSnapshot(config, inert).beacon
		let ownRuntimeId: string | null = null
		let ownRuntimeAt = 0

		let snapshot = initialSnapshot(config, inert)
		let scanning = false
		let scannedAt: number | null = null
		let lastPostedKey: string | null = null
		let lastPostedAt = 0
		/** Whether a snapshot went to the panels while the current scan ran. */
		let postedDuringScan = false
		let lastBarKey: string | null = null
		let intervalHandle: ReturnType<typeof setInterval> | null = null
		let intervalMs = 0
		let peerScanTimer: ReturnType<typeof setTimeout> | null = null

		const notified = new Map<string, number>()
		const logged = new Map<string, string>()
		const whoisCache = new Map<string, { at: number; who: WhoIs | null }>()
		const whoisInFlight = new Map<string, Promise<WhoIs | null>>()
		let whoisRunning = 0
		const whoisWaiting: (() => void)[] = []
		let statusInFlight: Promise<TailnetStatus | null> | null = null

		let tailscaleClient: { binary: string; client: TailscaleClient } | null = null
		let orcaClient: { binary: string; client: OrcaCli } | null = null

		// ---- helpers -----------------------------------------------------------------------

		const log = (message: string, max = 500): void => {
			orca.log(safeMessage(message, max))
		}

		/** Log `message` under `key` only when it differs from the last one logged there. */
		const logChange = (key: string, message: string | null, max = 500): void => {
			if (message === null) {
				logged.delete(key)
				return
			}
			if (logged.get(key) !== message) {
				logged.set(key, message)
				log(message, max)
			}
		}

		const notify = (key: string, body: string, minGapMs = DAY_MS): void => {
			if (!config.notifications || disposed) {
				return
			}
			const last = notified.get(key)
			if (last !== undefined && now() - last < minGapMs) {
				return
			}
			notified.set(key, now())
			orca.host.call('notifications.show', { title: 'Tailnet Pair', body }).catch(() => {
				// Notifications are best effort.
			})
		}

		/** This user's home and name, for a worker environment that lacks HOME or USER. */
		const currentUser = (): { home: string; name: string } | null => {
			try {
				const info = userInfo()
				return info.homedir && info.username ? { home: info.homedir, name: info.username } : null
			} catch {
				return null
			}
		}

		const tailscale = (): TailscaleClient => {
			const binary = resolveTailscaleBinary({ configured: config.tailscalePath, platform, env })
			if (!tailscaleClient || tailscaleClient.binary !== binary) {
				const childEnv = tailscaleEnv(env, platform, currentUser())
				tailscaleClient = {
					binary,
					client: deps.tailscale?.(binary, childEnv) ?? createTailscaleClient(binary, run, { env: childEnv })
				}
				logChange('tailscale-cli', `using the Tailscale CLI at ${binary}`)
			}
			return tailscaleClient.client
		}

		const orcaCli = (): OrcaCli => {
			const binary = resolveOrcaBinary({
				configured: config.orcaCliPath,
				platform,
				env,
				execPath: deps.execPath ?? process.execPath,
				resourcesPath: deps.resourcesPath ?? process.resourcesPath
			})
			if (!orcaClient || orcaClient.binary !== binary) {
				orcaClient = { binary, client: deps.orcaCli?.(binary) ?? createOrcaCli(binary, run, env) }
			}
			return orcaClient.client
		}

		const runtimeOf = (peerId: string): PeerRuntime => {
			let rt = runtime.get(peerId)
			if (!rt) {
				rt = newRuntime()
				runtime.set(peerId, rt)
			}
			return rt
		}

		const fail = (rt: PeerRuntime, message: string): void => {
			rt.failures += 1
			rt.backoffUntil = now() + backoffMs(rt.failures)
			rt.lastError = safeMessage(message)
		}

		const succeed = (rt: PeerRuntime): void => {
			rt.failures = 0
			rt.backoffUntil = 0
			rt.lastError = null
			rt.waiting = false
		}

		const resetRuntime = (peerId: string): void => {
			const rt = runtimeOf(peerId)
			if (!rt.pairing) {
				succeed(rt)
				rt.lastRequestAt = 0
			}
		}

		const findNode = (peerId: string): TailnetNode | undefined => status?.peers.find((p) => p.id === peerId)

		/** Waits in progress, by peer. Cut short when the plugin stops, pairing is turned off or the peer is ignored. */
		const sleepers = new Map<() => void, string>()

		const pause = (peerId: string, ms: number): Promise<void> =>
			new Promise((resolve) => {
				if (disposed) {
					resolve()
					return
				}
				let timer: ReturnType<typeof setTimeout> | undefined
				const done = (): void => {
					clearTimeout(timer)
					sleepers.delete(done)
					resolve()
				}
				sleepers.set(done, peerId)
				if (deps.delay) {
					void deps.delay(ms).then(done, done)
				} else {
					timer = setTimeout(done, ms)
					unrefTimer(timer)
				}
			})

		/** End the waits for `peerId`, or every wait. */
		const wake = (peerId?: string): void => {
			for (const [done, id] of [...sleepers]) {
				if (peerId === undefined || id === peerId) {
					done()
				}
			}
		}

		// ---- state, snapshot, status bar: written only on change ---------------------------

		const writeState = async (): Promise<void> => {
			const key = stateKey(state)
			if (key === lastPersistedKey) {
				return
			}
			lastPersistedKey = key
			try {
				await orca.storage.set(STATE_KEY, state as unknown as JsonValue)
			} catch {
				lastPersistedKey = null
			}
		}

		const setState = (next: PersistedState): void => {
			if (next === state) {
				return
			}
			state = next
			if (!persistTimer && !disposed) {
				persistTimer = setTimeout(() => {
					persistTimer = null
					void writeState()
				}, PERSIST_DELAY_MS)
				unrefTimer(persistTimer)
			}
		}

		const reconcileInput = (): ReconcileInput => ({
			now: now(),
			config,
			status,
			state,
			probes,
			matches,
			runtime
		})

		const publish = (force = false): void => {
			if (disposed) {
				return
			}
			const key = snapshotKey(snapshot)
			if (force || key !== lastPostedKey) {
				lastPostedKey = key
				lastPostedAt = now()
				postedDuringScan = true
				orca.panels.post('tailnet.changed', snapshot)
			}
			const bar = statusBarProps(snapshot)
			const barKey = JSON.stringify(bar)
			if (barKey !== lastBarKey) {
				lastBarKey = barKey
				orca.host.call('statusBar.update', bar).catch(() => {
					// The status bar exists only in the desktop app.
				})
			}
		}

		const rebuild = (force = false): TailnetSnapshot => {
			const views = buildPeerViews(reconcileInput())
			snapshot = {
				version: PLUGIN_VERSION,
				enabled: config.enabled,
				scanning,
				scannedAt,
				tailscale: tsState,
				orcaCli: orcaCliState,
				beacon: beaconState,
				autoApprove: config.autoApprove,
				trustSummary: describeTrust(config),
				peers: views,
				counts: countPeers(views)
			}
			publish(force)
			return snapshot
		}

		const recomputeMatches = (): void => {
			matches = matchEnvironments(environments, {
				self: status?.self ?? null,
				peers: status?.peers ?? [],
				addresses: state.addresses,
				pairings: state.pairings,
				knownAs: state.knownAs,
				runtimeIds
			})
		}

		// ---- Orca: environments and this runtime -------------------------------------------

		const refreshEnvironments = async (): Promise<void> => {
			const cli = orcaCli()
			try {
				environments = await cli.listEnvironments()
				environmentsOk = true
				orcaCliState = { ok: true, message: `Using ${cli.binary}.` }
				logChange('orca-cli', null)
				// Forget records of environments that are gone, so a removed one can be paired again.
				let next = state
				for (const [peerId, rec] of Object.entries(state.pairings)) {
					if (!environments.some((e) => e.id === rec.envId)) {
						next = forgetPairing(next, peerId)
					}
				}
				const names = new Set(environments.map((e) => e.name.trim().toLowerCase()))
				for (const [peerId, known] of Object.entries(state.knownAs)) {
					if (!names.has(known.envName.trim().toLowerCase())) {
						next = forgetKnownAs(next, peerId)
					}
				}
				setState(next)
			} catch (error) {
				environmentsOk = false
				const message = error instanceof Error ? error.message : String(error)
				orcaCliState = { ok: false, message: safeMessage(message) }
				logChange('orca-cli', `cannot read Orca environments: ${message}`)
			}
		}

		const refreshOwnRuntimeId = async (): Promise<void> => {
			if (ownRuntimeId && now() - ownRuntimeAt < RUNTIME_ID_REFRESH_MS) {
				return
			}
			try {
				ownRuntimeId = (await orcaCli().status()).runtimeId
				ownRuntimeAt = now()
			} catch {
				// Only used to help peers recognize this machine; not fatal.
			}
		}

		// ---- policy: who may get a link, judged at the moment it matters -------------------

		/** Pairing is on and this activation is still the live one. */
		const isActive = (): boolean => !disposed && config.enabled

		/** Phones and TVs are left out (never probed, listed or answered) unless the person asks for them. */
		const shown = (node: TailnetNode): boolean => config.includeMobileNodes || !isMobileNode(node)

		const evaluateCaller = (node: TailnetNode, st: TailnetStatus): BeaconCaller => {
			const trust = decideTrust(node, st.self, config)
			const match = matches.get(node.id)
			return {
				node,
				trusted: trust.trusted,
				approved: !!state.approved[node.id] || (config.autoApprove && trust.trusted),
				ignored: !!state.ignored[node.id],
				pairedWithYou:
					scannedAt === null ? null : match ? match.addressState !== 'stale' : !!state.knownAs[node.id]
			}
		}

		/** The caller judged again by the policy in force now; never runs a process. */
		const recheck = (nodeId: string): BeaconCaller | null => {
			if (!isActive() || !status?.self) {
				return null
			}
			const node = status.peers.find((p) => p.id === nodeId)
			return node && shown(node) ? evaluateCaller(node, status) : null
		}

		/** Whether outbound work for a peer (saving or removing its environment) may still go ahead. */
		const stillWanted = (peerId: string): boolean => {
			const current = recheck(peerId)
			return !!current && current.trusted && current.approved && !current.ignored
		}

		// ---- the beacon --------------------------------------------------------------------

		/** A status no older than 30 s; concurrent callers share one `tailscale status` run. */
		const freshStatus = async (): Promise<TailnetStatus | null> => {
			if (status && now() - statusAt < STATUS_FRESH_MS) {
				return status
			}
			if (!statusInFlight) {
				statusInFlight = (async () => {
					try {
						const next = await tailscale().status()
						if (next.running) {
							status = next
							statusAt = now()
						}
					} catch {
						// Keep the last known status.
					} finally {
						statusInFlight = null
					}
					return status
				})()
			}
			return statusInFlight
		}

		const acquireWhoisSlot = (): Promise<void> => {
			if (whoisRunning < WHOIS_CONCURRENCY) {
				whoisRunning += 1
				return Promise.resolve()
			}
			return new Promise((resolve) => whoisWaiting.push(resolve))
		}

		const releaseWhoisSlot = (): void => {
			const next = whoisWaiting.shift()
			if (next) {
				next()
			} else {
				whoisRunning -= 1
			}
		}

		/** Cached for a while per address; concurrent lookups of one address share a single run. */
		const whois = (ip: string): Promise<WhoIs | null> => {
			const cached = whoisCache.get(ip)
			if (cached && now() - cached.at < WHOIS_CACHE_MS) {
				return Promise.resolve(cached.who)
			}
			const pending = whoisInFlight.get(ip)
			if (pending) {
				return pending
			}
			const run = (async () => {
				await acquireWhoisSlot()
				let who: WhoIs | null = null
				try {
					who = await tailscale().whois(ip)
				} catch {
					who = null
				} finally {
					releaseWhoisSlot()
				}
				whoisCache.set(ip, { at: now(), who })
				return who
			})().finally(() => whoisInFlight.delete(ip))
			whoisInFlight.set(ip, run)
			return run
		}

		const identify = async (remoteIp: string): Promise<BeaconCaller | null> => {
			const st = await freshStatus()
			if (!st?.self || !isActive()) {
				return null
			}
			const byIp = st.peers.find((p) => p.ips.includes(remoteIp))
			const who = await whois(remoteIp)
			const node = who ? st.peers.find((p) => p.id === who.nodeId) : byIp
			// Both sources must agree on who owns the address.
			if (!node || (byIp && byIp.id !== node.id) || !shown(node) || !isActive()) {
				return null
			}
			return evaluateCaller(node, st)
		}

		let mintChain: Promise<unknown> = Promise.resolve()
		const mintLink = (address: string, nodeId: string): Promise<string> => {
			const run = mintChain.then(async () => {
				// Queued behind other mints: check again that this peer may still have a link.
				if (!stillWanted(nodeId)) {
					throw new Error('the peer is no longer approved on this machine')
				}
				const link = await orcaCli().mintLink(address)
				// Never hand out a link that dials somewhere other than what the peer asked for.
				if (summarizeLink(link)?.host !== normalizeHost(address)) {
					throw new Error('Orca returned an access link for another address.')
				}
				return link
			})
			mintChain = run.catch(() => undefined)
			return run
		}

		const schedulePeerScan = (): void => {
			if (peerScanTimer || disposed || inert) {
				return
			}
			peerScanTimer = setTimeout(() => {
				peerScanTimer = null
				requestScan('peer')
			}, PEER_SCAN_DELAY_MS)
			unrefTimer(peerScanTimer)
		}

		const beaconHandler = createBeaconHandler({
			identify,
			recheck,
			isActive,
			ownAddresses: () =>
				status?.self ? [...(status.self.dnsName ? [status.self.dnsName] : []), ...status.self.ips] : [],
			mintLink,
			onPairRequest: (caller) => {
				const isNew = !state.requests[caller.node.id]
				setState(noteRequest(state, caller.node.id, caller.node.name, now()))
				if (isNew) {
					log(`${caller.node.name} asked to pair; waiting for approval in the panel`)
					notify(
						`request:${caller.node.id}`,
						`${caller.node.name} wants to pair with this Orca. Open Tailnet Pair to approve or ignore it.`
					)
				}
				rebuild()
			},
			onLinkServed: (caller) => {
				log(`gave ${caller.node.name} an access link to this Orca`)
				// The peer just paired with us; pair back soon instead of at the next interval.
				const match = matches.get(caller.node.id)
				if (!(match && isSavedHereMatch(match)) && !state.knownAs[caller.node.id]) {
					schedulePeerScan()
				}
			},
			runtimeId: () => ownRuntimeId,
			log,
			now,
			allowNonTailnetSources: deps.allowNonTailnetBeaconCallers === true
		})

		const describeListeners = (port: number): TailnetSnapshot['beacon'] => {
			const bound = [...listeners.keys()]
			const failed = [...bindRetry.values()].map((r) => r.error).filter((e) => e.length > 0)
			return {
				listening: bound.length > 0,
				port,
				addresses: bound,
				message:
					failed.length > 0
						? `${failed.join('; ')}${bound.length > 0 ? ' (retrying)' : ''}`
						: bound.length > 0
							? `Listening on port ${port}.`
							: 'No Tailscale address to listen on.'
			}
		}

		const closeBeacon = async (message = 'Not listening.'): Promise<void> => {
			const current = [...listeners.values()]
			listeners.clear()
			bindRetry.clear()
			beaconState = { listening: false, port: config.beaconPort, addresses: [], message }
			await Promise.all(current.map((l) => l.close().catch(() => undefined)))
		}

		/**
		 * Listen on each of this machine's Tailscale addresses. An address that fails to bind (the
		 * port is taken, say) is retried on later scans with a growing delay; the others keep serving.
		 */
		const ensureBeacon = async (addresses: readonly string[], port: number): Promise<void> => {
			if (!isActive()) {
				return
			}
			if (port !== listenPort) {
				await closeBeacon()
				listenPort = port
			}
			for (const [address, listener] of [...listeners]) {
				if (!addresses.includes(address)) {
					listeners.delete(address)
					await listener.close().catch(() => undefined)
				}
			}
			for (const address of [...bindRetry.keys()]) {
				if (!addresses.includes(address)) {
					bindRetry.delete(address)
				}
			}
			for (const address of addresses) {
				if (listeners.has(address)) {
					continue
				}
				const retry = bindRetry.get(address)
				if (retry && now() < retry.retryAt) {
					continue
				}
				const listener = await startBeacon(beaconHandler, [address], port)
				if (!isActive() || port !== listenPort) {
					// Turned off or reloaded while binding: never leave a listener behind.
					await listener.close().catch(() => undefined)
					return
				}
				if (listener.addresses.length > 0) {
					listeners.set(address, listener)
					bindRetry.delete(address)
					logChange(`beacon:${address}`, `listening for peers on ${address} port ${port}`)
				} else {
					await listener.close().catch(() => undefined)
					const failures = (retry?.failures ?? 0) + 1
					const error = listener.errors.join('; ') || `cannot listen on ${address}:${port}`
					bindRetry.set(address, { failures, retryAt: now() + bindBackoffMs(failures), error })
					logChange(`beacon:${address}`, `pairing port: ${error}`)
				}
			}
			beaconState = describeListeners(port)
		}

		// ---- probing and pairing -----------------------------------------------------------

		const probePeer = async (node: TailnetNode, st: TailnetStatus): Promise<ProbeInfo> => {
			const dialIp = node.ips.find((ip) => isIPv4Literal(ip)) ?? node.ips[0] ?? null
			if (!dialIp) {
				return { address: null, addressKind: null, dialIp: null, orcaPortOpen: null, latencyMs: null, hello: null }
			}
			const timeout = config.probeTimeoutMs
			const useDns = config.useMagicDns && st.magicDnsEnabled && !!node.dnsName
			const helloStarted = performance.now()
			const [dnsOk, tcp, hello] = await Promise.all([
				useDns && node.dnsName ? resolvesTo(node.dnsName, node.ips, timeout) : Promise.resolve(false),
				probeTcp(dialIp, config.orcaPort, timeout),
				fetchHello(dialIp, config.beaconPort, timeout).then((value): [HelloResult, number] => [
					value,
					Math.round(performance.now() - helloStarted)
				])
			])
			const [helloResult, helloMs] = hello
			return {
				address: dnsOk && node.dnsName ? node.dnsName : dialIp,
				addressKind: dnsOk && node.dnsName ? 'magicdns' : 'ip',
				dialIp,
				orcaPortOpen: tcp.open,
				latencyMs: tcp.latencyMs ?? (helloResult.kind === 'absent' ? null : helloMs),
				hello: helloResult
			}
		}

		/**
		 * Ask a peer's beacon for a link. A peer that is busy, or gives out one link every few
		 * seconds, is asked once more after the wait it names, when that is short. On anything but
		 * success the reason lands in `rt`.
		 */
		const obtainLink = async (node: TailnetNode, probe: ProbeInfo, rt: PeerRuntime): Promise<string | null> => {
			if (!probe.dialIp || !probe.address) {
				fail(rt, `No address to reach ${node.name}.`)
				return null
			}
			for (let attempt = 1; ; attempt += 1) {
				rt.lastRequestAt = now()
				const result = await requestLink(probe.dialIp, config.beaconPort, probe.address, LINK_TIMEOUT_MS)
				switch (result.kind) {
					case 'ok': {
						const check = checkPeerLink(result.link, [...(node.dnsName ? [node.dnsName] : []), ...node.ips])
						if (!check.ok) {
							fail(rt, `${node.name}: ${check.reason}.`)
							return null
						}
						rt.waiting = false
						return result.link
					}
					case 'pending':
						rt.waiting = true
						rt.lastError = null
						return null
					case 'refused':
						fail(rt, `${node.name} refused to pair: ${result.reason}.`)
						return null
					case 'rate-limited':
					case 'busy': {
						const waitMs = result.retryAfterMs ?? (result.kind === 'busy' ? BUSY_RETRY_MS : MINT_MIN_INTERVAL_MS)
						if (attempt === 1 && waitMs <= RETRY_WAIT_MAX_MS) {
							if (cancelled(node.id, rt)) {
								return null
							}
							await pause(node.id, waitMs + RETRY_MARGIN_MS)
							if (cancelled(node.id, rt)) {
								return null
							}
							continue
						}
						rt.backoffUntil = now() + Math.max(waitMs, 30_000)
						rt.lastError =
							result.kind === 'busy'
								? `${node.name} was too busy to make an access link.`
								: `${node.name} makes only a few access links in a row; it can make the next in ${aboutWait(waitMs)}.`
						return null
					}
					case 'unavailable':
						fail(rt, `${node.name} could not create an access link: ${result.reason}.`)
						return null
					default:
						fail(rt, `Could not get an access link from ${node.name}: ${result.reason}.`)
						return null
				}
			}
		}

		const afterSaved = (node: TailnetNode, rt: PeerRuntime, saved: { id: string; name: string }, verb: string): void => {
			setState(recordPairing(state, node.id, saved.id, saved.name, now()))
			preferredNames.delete(node.id)
			succeed(rt)
			log(`${verb} ${node.name}; saved as environment ${saved.name}`)
			notify(`paired:${node.id}`, `${verb} ${node.name}. It is saved in Orca as ${saved.name}.`, 0)
		}

		/** Stop an outbound change for a peer that lost approval, was ignored, or pairing was turned off. */
		const cancelled = (peerId: string, rt: PeerRuntime): boolean => {
			if (stillWanted(peerId)) {
				return false
			}
			rt.lastError = disposed || !config.enabled ? null : 'Stopped: this peer is no longer approved here.'
			return true
		}

		const pairWith = async (peerId: string): Promise<void> => {
			const node = findNode(peerId)
			const probe = probes.get(peerId)
			if (!node || !probe) {
				return
			}
			const rt = runtimeOf(peerId)
			rt.pairing = true
			rebuild()
			try {
				const link = await obtainLink(node, probe, rt)
				if (!link || cancelled(peerId, rt)) {
					return
				}
				const name = uniqueEnvironmentName(preferredNames.get(peerId) ?? node.name, environments)
				try {
					afterSaved(node, rt, await orcaCli().addEnvironment(name, link), 'Paired with')
				} catch (error) {
					if (error instanceof OrcaCliError && error.kind === 'already-paired' && error.existingName) {
						// Orca matched the server key this link presents to a saved server. The key is
						// claimed, not proven, but only a peer approved here can send a link, and approval
						// already gives it full access to this machine; see "Repair" in the README.
						setState(recordKnownAs(state, peerId, error.existingName, now()))
						succeed(rt)
						log(`${node.name} is already saved in Orca as ${error.existingName}; not pairing it again`)
					} else {
						const message = error instanceof Error ? error.message : String(error)
						fail(rt, `Saving ${node.name} in Orca failed: ${message}`)
						log(`saving ${node.name} failed: ${message}`)
					}
				}
				await refreshEnvironments()
				recomputeMatches()
			} finally {
				rt.pairing = false
			}
		}

		type RepairTarget = { ok: true; match: EnvMatch } | { ok: false; reason: string }

		/**
		 * The environment the person confirmed, checked against a fresh `orca environment list`: it
		 * must still exist with the same endpoint, still be this peer's verified match, and still need
		 * repair. Otherwise the reason says why nothing is removed.
		 */
		const confirmedTarget = async (request: RepairRequest): Promise<RepairTarget> => {
			await refreshEnvironments()
			recomputeMatches()
			if (!environmentsOk) {
				return { ok: false, reason: `Could not read Orca's saved servers, so nothing was removed: ${orcaCliState.message}` }
			}
			const env = environments.find((e) => e.id === request.envId)
			const match = matches.get(request.peerId)
			if (!env || env.endpoint !== request.endpoint || !match || match.env.id !== request.envId || !match.verified) {
				return {
					ok: false,
					reason:
						'The saved environment changed since you confirmed the repair, so nothing was removed. Review it and confirm again.'
				}
			}
			if (!needsRepair(match, probes.get(request.peerId))) {
				return { ok: false, reason: `${match.env.name} needs no repair any more, so nothing was removed.` }
			}
			return { ok: true, match }
		}

		const repair = async (request: RepairRequest): Promise<void> => {
			const { peerId } = request
			const node = findNode(peerId)
			const probe = probes.get(peerId)
			const rt = runtimeOf(peerId)
			if (!node || !probe) {
				rt.pairing = false
				if (isActive()) {
					rt.lastError = 'Repair stopped before removing anything: this peer cannot be reached now.'
				}
				return
			}
			rt.pairing = true
			rebuild()
			/** No link (or no second link) from the peer: say why and what to do, unless pairing stopped here. */
			const noLink = (context = ''): void => {
				if (!isActive()) {
					return
				}
				if (rt.waiting) {
					rt.lastError = `${context}Approve this machine in Tailnet Pair on ${node.name}, then press Repair again.`
				} else if (stillWanted(peerId)) {
					const reason = rt.lastError ?? `${node.name} gave no access link.`
					rt.lastError = safeMessage(`${context}Nothing was removed: ${reason} Press Repair to try again.`)
				}
				// Otherwise `cancelled` already said the peer is no longer approved here.
			}
			try {
				const target = await confirmedTarget(request)
				if (!target.ok) {
					fail(rt, target.reason)
					return
				}
				// The owner confirmed the repair: that is an approval of this peer too.
				setState(approve(state, peerId, node.name, now()))
				let link = await obtainLink(node, probe, rt)
				if (!link) {
					noLink()
					return
				}
				if (cancelled(peerId, rt)) {
					return
				}
				const oldName = target.match.env.name
				if (!keyVerified(target.match)) {
					// Only its address ties this environment to the peer. Before removing anything, let Orca
					// compare the peer's server key with it: saving the peer's link either names this
					// environment as the same server, or shows it is another one.
					try {
						const added = await orcaCli().addEnvironment(uniqueEnvironmentName(node.name, environments), link)
						afterSaved(node, rt, added, 'Paired with')
						rt.lastError = `Kept ${oldName}: Orca says it is a different server. ${node.name} is now saved as ${added.name}.`
						await refreshEnvironments()
						recomputeMatches()
						return
					} catch (error) {
						if (!(error instanceof OrcaCliError && error.kind === 'already-paired')) {
							fail(rt, `Could not check ${oldName} with Orca: ${error instanceof Error ? error.message : String(error)}`)
							return
						}
						if (error.existingName?.trim().toLowerCase() !== oldName.trim().toLowerCase()) {
							if (error.existingName) {
								setState(recordKnownAs(state, peerId, error.existingName, now()))
							}
							fail(rt, `Kept ${oldName}: Orca says ${node.name} is saved as ${error.existingName ?? 'another server'}.`)
							return
						}
						// The same server, by the key its link presents. Orca spent that link: it swaps a link
						// for a token of its own before it compares keys. So ask for another one; the peer
						// makes one link every few seconds, and obtainLink waits that out.
						setState(recordKnownAs(state, peerId, oldName, now()))
					}
					link = await obtainLink(node, probe, rt)
					if (!link) {
						noLink(`Orca says ${oldName} is ${node.name}'s server. `)
						return
					}
					if (cancelled(peerId, rt)) {
						return
					}
				}
				// Last look right before removing: the exact environment the person confirmed.
				const current = await confirmedTarget(request)
				if (!current.ok) {
					fail(rt, current.reason)
					return
				}
				if (cancelled(peerId, rt)) {
					return
				}
				try {
					await orcaCli().removeEnvironment(request.envId)
				} catch (error) {
					fail(rt, `Could not remove ${oldName}: ${error instanceof Error ? error.message : String(error)}`)
					return
				}
				setState(forgetPairing(state, peerId))
				preferredNames.set(peerId, oldName)
				log(`repair: removed environment ${oldName} (${target.match.host}) to re-pair ${node.name}`)
				let saved: { id: string; name: string } | null = null
				let lastError = ''
				try {
					saved = await orcaCli().addEnvironment(oldName, link)
				} catch (error) {
					lastError = error instanceof Error ? error.message : String(error)
					// Saving may have spent the link; ask for another once (after the peer's short wait).
					const again = await obtainLink(node, probe, rt)
					if (again && !cancelled(peerId, rt)) {
						try {
							saved = await orcaCli().addEnvironment(oldName, again)
						} catch (second) {
							lastError = second instanceof Error ? second.message : String(second)
						}
					}
				}
				if (saved) {
					afterSaved(node, rt, saved, 'Repaired')
				} else {
					fail(
						rt,
						`Removed ${oldName}, but saving the new pairing failed: ${lastError || 'no access link'}. Tailnet Pair retries on its next scan.`
					)
				}
				await refreshEnvironments()
				recomputeMatches()
			} finally {
				rt.pairing = false
			}
		}

		// ---- the scan ----------------------------------------------------------------------

		const applyTailscaleError = (error: unknown): void => {
			const message = error instanceof Error ? safeMessage(error.message, 400) : 'tailscale failed.'
			const kind = error instanceof TailscaleError ? error.kind : 'failed'
			const diagnostics = error instanceof TailscaleError ? error.diagnostics : null
			tsState = {
				state: kind === 'missing' ? 'missing' : kind === 'stopped' ? 'stopped' : 'error',
				message,
				selfName: null,
				selfDnsName: null,
				magicDns: false,
				cli: tailscaleClient?.binary ?? null,
				diagnostics
			}
			// Which binary ran, how it ended and what it printed, so a failure can be diagnosed.
			logChange('tailscale', `tailscale: ${message}${diagnostics ? ` (${describeDiagnostics(diagnostics)})` : ''}`, 1200)
		}

		const applyStatus = (st: TailnetStatus): void => {
			status = st
			statusAt = now()
			const needsLogin = /^Needs(Login|MachineAuth)$/.test(st.backendState)
			tsState = {
				state: st.running ? 'running' : needsLogin ? 'needs-login' : 'stopped',
				message: st.running
					? `Connected as ${st.self?.name ?? 'this machine'}.`
					: needsLogin
						? 'Tailscale needs you to log in on this machine.'
						: `Tailscale is ${st.backendState.toLowerCase()} on this machine.`,
				selfName: st.self?.name ?? null,
				selfDnsName: st.self?.dnsName ?? null,
				magicDns: st.magicDnsEnabled,
				cli: tailscaleClient?.binary ?? null,
				diagnostics: null
			}
			logChange('tailscale', st.running ? null : `tailscale: ${tsState.message}`)
		}

		const runScan = async (force: boolean): Promise<void> => {
			config = parseConfig(await orca.settings.get().catch(() => ({})))
			if (disposed) {
				return
			}
			// Only a scan the person asked for shows as one in progress. A background scan that posts a
			// change midway would otherwise leave the panel on "Scanning…", its Scan now disabled.
			scanning = force
			postedDuringScan = false
			if (force) {
				rebuild()
			}
			try {
				if (!config.enabled) {
					await closeBeacon('Turned off in settings.')
					probes = new Map()
					tsState = { ...tsState, state: 'unknown', message: 'Turned off in settings.', diagnostics: null }
					return
				}
				let st: TailnetStatus
				try {
					st = await tailscale().status()
				} catch (error) {
					applyTailscaleError(error)
					probes = new Map()
					await closeBeacon('Tailscale is not available.')
					return
				}
				if (!isActive()) {
					// Turned off or shut down while Tailscale answered: the next scan reports it.
					return
				}
				applyStatus(st)
				if (!st.running || !st.self) {
					probes = new Map()
					await closeBeacon('Tailscale is not connected.')
					return
				}
				// Address history only for peers that matter here, and none for machines that left.
				const tracked = st.peers.filter(
					(p) =>
						shown(p) &&
						(decideTrust(p, st.self, config).trusted ||
							!!state.approved[p.id] ||
							!!state.pairings[p.id] ||
							!!state.knownAs[p.id])
				)
				const present = new Set(st.peers.map((p) => p.id))
				setState(dropExpiredRequests(rememberAddresses(state, tracked, present), now()))
				await ensureBeacon(st.self.ips, config.beaconPort)
				await refreshOwnRuntimeId()
				await refreshEnvironments()

				const self = st.self
				const targets = st.peers.filter(
					(p) => p.online && !state.ignored[p.id] && shown(p) && decideTrust(p, self, config).trusted
				)
				const next = new Map<string, ProbeInfo>()
				await mapLimit(targets, PROBE_CONCURRENCY, async (peer) => {
					next.set(peer.id, await probePeer(peer, st))
				})
				if (disposed) {
					return
				}
				for (const [peerId, info] of next) {
					const before = probes.get(peerId)?.hello
					if (info.hello?.kind === 'busy' && before && before.kind !== 'absent' && before.kind !== 'busy') {
						// Turned away under load: Tailnet Pair still runs there, so its last answer stands.
						next.set(peerId, { ...info, hello: before, busy: true })
					}
				}
				probes = next
				for (const [peerId, probe] of probes) {
					if (probe.hello?.kind === 'ok') {
						if (probe.hello.hello.runtimeId) {
							runtimeIds[peerId] = probe.hello.hello.runtimeId
						}
						const rt = runtime.get(peerId)
						if (rt?.waiting && probe.hello.hello.approvedYou) {
							rt.waiting = false
						}
					}
				}
				recomputeMatches()
				const views = rebuild().peers
				for (const view of views) {
					if (view.status === 'needs-repair') {
						notify(`repair:${view.id}`, `${view.name}'s saved address is out of date. Open Tailnet Pair to repair it.`)
					}
				}
				if (!environmentsOk) {
					return
				}
				for (const peerId of pairCandidates(views, reconcileInput())) {
					if (disposed || !config.enabled) {
						break
					}
					await pairWith(peerId)
					rebuild()
				}
			} finally {
				scanning = false
				scannedAt = now()
				if (!disposed) {
					// A snapshot posted midway carries the previous scan's time: post the finished one too,
					// and refresh "Last scan" now and then when nothing changed.
					rebuild(force || postedDuringScan || now() - lastPostedAt >= SCAN_POST_REFRESH_MS)
					deps.onSettled?.(snapshot)
				}
			}
		}

		// ---- one background queue ----------------------------------------------------------

		let queue: Promise<void> = Promise.resolve()
		let scanQueued = false
		let forceNextPost = false

		const enqueue = (label: string, op: () => Promise<void>): void => {
			queue = queue
				.then(async () => {
					if (!disposed) {
						await op()
					}
				})
				.catch((error: unknown) => {
					log(`${label} failed: ${error instanceof Error ? error.message : String(error)}`)
				})
		}

		/** Queue a scan unless one is already waiting to start; returns whether one was queued. */
		const requestScan = (trigger: 'timer' | 'manual' | 'action' | 'peer' | 'startup'): boolean => {
			if (disposed || inert) {
				return false
			}
			if (trigger === 'manual' || trigger === 'action') {
				forceNextPost = true
			}
			if (scanQueued) {
				return false
			}
			scanQueued = true
			enqueue('scan', async () => {
				scanQueued = false
				const force = forceNextPost
				forceNextPost = false
				await runScan(force)
			})
			return true
		}

		const restartTimer = (): void => {
			const ms = deps.intervalMs ?? config.scanIntervalSeconds * 1000
			if (intervalHandle && ms === intervalMs) {
				return
			}
			if (intervalHandle) {
				clearInterval(intervalHandle)
				intervalHandle = null
			}
			if (disposed || inert || deps.disableTimers) {
				return
			}
			intervalMs = ms
			intervalHandle = setInterval(() => requestScan('timer'), ms)
			unrefTimer(intervalHandle)
		}

		// ---- panel requests and commands ---------------------------------------------------

		const peerIdFrom = (input: unknown): string => {
			const id = input && typeof input === 'object' ? (input as { peerId?: unknown }).peerId : undefined
			if (typeof id !== 'string' || id.length === 0 || id.length > 128) {
				throw requestError('invalid_params', 'peerId is required.')
			}
			return id
		}

		const viewOf = (peerId: string): PeerView => {
			const view = snapshot.peers.find((p) => p.id === peerId)
			if (!view) {
				throw requestError('invalid_params', 'That peer is not on the tailnet any more.')
			}
			return view
		}

		const disposables = [
			orca.panels.handle('tailnet.state', async () => snapshot),
			orca.panels.handle('tailnet.scan', async () => {
				const queued = requestScan('manual') || scanQueued
				return queued ? { ...snapshot, scanning: true } : snapshot
			}),
			orca.panels.handle('tailnet.approve', async (input) => {
				const peerId = peerIdFrom(input)
				const view = viewOf(peerId)
				if (!view.trusted) {
					throw requestError('conflict', `${view.name} is not trusted by this machine's settings (${view.trustReason}).`)
				}
				setState(approve(state, peerId, view.name, now()))
				resetRuntime(peerId)
				void writeState()
				log(`approved ${view.name}`)
				rebuild()
				requestScan('action')
				return snapshot
			}),
			orca.panels.handle('tailnet.ignore', async (input) => {
				const peerId = peerIdFrom(input)
				const view = viewOf(peerId)
				setState(ignore(state, peerId, view.name, now()))
				// A pairing or repair waiting to ask this peer again stops now, not after its wait.
				wake(peerId)
				resetRuntime(peerId)
				void writeState()
				log(`ignored ${view.name}`)
				return rebuild()
			}),
			orca.panels.handle('tailnet.unignore', async (input) => {
				const peerId = peerIdFrom(input)
				setState(unignore(state, peerId))
				resetRuntime(peerId)
				void writeState()
				rebuild()
				requestScan('action')
				return snapshot
			}),
			orca.panels.handle('tailnet.repair', async (input) => {
				const peerId = peerIdFrom(input)
				const fields = input as { confirm?: unknown; envId?: unknown; endpoint?: unknown }
				if (fields.confirm !== true) {
					throw requestError(
						'invalid_params',
						'Repair removes the saved environment and saves a new one with a new id. Confirm it first.'
					)
				}
				if (typeof fields.envId !== 'string' || typeof fields.endpoint !== 'string') {
					throw requestError('invalid_params', 'Repair needs the environment you confirmed (envId and endpoint).')
				}
				const view = viewOf(peerId)
				if (!view.canRepair || !view.environment) {
					throw requestError('conflict', `${view.name} cannot be repaired now: ${view.message}`)
				}
				if (view.environment.id !== fields.envId || view.environment.endpoint !== fields.endpoint) {
					throw requestError(
						'conflict',
						`${view.name}'s saved environment changed since you confirmed. Review it and confirm again.`
					)
				}
				const request: RepairRequest = { peerId, envId: fields.envId, endpoint: fields.endpoint }
				runtimeOf(peerId).pairing = true
				enqueue('repair', async () => {
					await repair(request)
					rebuild(true)
					deps.onSettled?.(snapshot)
				})
				return rebuild()
			}),
			orca.commands.register('tailnetPair.scanNow', async () => {
				if (inert) {
					return 'Background scanning is off in this test run.'
				}
				return requestScan('manual') ? 'Scanning the tailnet in the background.' : 'A scan is already queued.'
			}),
			orca.settings.onDidChange(() => {
				void (async () => {
					config = parseConfig(await orca.settings.get().catch(() => ({})))
					if (disposed) {
						return
					}
					if (!config.enabled) {
						// Off means off now: close the pairing port at once, not after a scan in flight.
						wake()
						await closeBeacon('Turned off in settings.')
					}
					restartTimer()
					rebuild()
					requestScan('action')
				})()
			})
		]

		// ---- startup and shutdown ----------------------------------------------------------

		void (async () => {
			await previous.catch(() => undefined)
			try {
				const saved = await orca.storage.get(STATE_KEY)
				state = parseState(saved)
				lastPersistedKey = saved ? stateKey(state) : null
			} catch {
				state = emptyState()
			}
			try {
				config = parseConfig(await orca.settings.get())
			} catch {
				config = parseConfig({})
			}
			if (disposed) {
				return
			}
			rebuild()
			restartTimer()
			requestScan('startup')
		})()

		activeCleanup = async () => {
			disposed = true
			if (intervalHandle) {
				clearInterval(intervalHandle)
				intervalHandle = null
			}
			if (peerScanTimer) {
				clearTimeout(peerScanTimer)
				peerScanTimer = null
			}
			if (persistTimer) {
				clearTimeout(persistTimer)
				persistTimer = null
			}
			for (const d of disposables) {
				d.dispose()
			}
			wake()
			// Stop answering peers first, then give work in flight a moment to see it is over: every
			// step after a wait checks `disposed`, and a listener bound meanwhile is closed again.
			// State is saved before that wait too, and again after it if anything changed.
			await closeBeacon()
			await writeState()
			let waited: ReturnType<typeof setTimeout> | undefined
			await Promise.race([
				queue,
				new Promise<void>((resolve) => {
					waited = setTimeout(resolve, deps.cleanupWaitMs ?? CLEANUP_WAIT_MS)
					unrefTimer(waited)
				})
			])
			clearTimeout(waited)
			await closeBeacon()
			await writeState()
		}
	}
}

export async function deactivate(): Promise<void> {
	const cleanup = activeCleanup
	activeCleanup = null
	await cleanup?.()
}

const defaultActivate = createWorkerActivator()
export default defaultActivate
