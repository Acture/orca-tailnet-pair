// The beacon: a tiny HTTP server bound only to this machine's Tailscale addresses, through which
// two copies of this plugin exchange access links.
//
//   GET  /v1/hello  -> who answers here (version, runtime id, whether it approved the caller)
//   POST /v1/pair   -> an access link for this Orca, if the caller is trusted and approved
//
// The caller is never taken at its word: it is identified from the TCP source address with
// `tailscale whois`. Tailscale authenticates that address with WireGuard, and TCP cannot finish
// a handshake from a spoofed one. Traffic stays inside the tailnet's encrypted tunnels.
//
// Browsers are refused outright. A web page open on a trusted peer would otherwise reach this
// port from that peer's address; with DNS rebinding it could even read the answer. Requests that
// carry browser headers (Origin, Sec-Fetch-*) or a Host other than this machine's own tailnet
// address never get past the first check, and a link request must be sent as JSON.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { BEACON_PROTOCOL, PLUGIN_VERSION } from './protocol.ts'
import { isLoopback, isTailscaleIp, normalizeHost, normalizeRemoteAddress } from './net-util.ts'
import { BEACON_APP } from './probe.ts'
import { safeMessage } from './secrets.ts'
import type { TailnetNode } from './tailscale.ts'

const MAX_BODY_BYTES = 4096
const HOUR_MS = 60 * 60 * 1000
/** At most one link per peer this often, and this many an hour. */
export const MINT_MIN_INTERVAL_MS = 5_000
export const MINT_MAX_PER_HOUR = 30
/**
 * Requests handled at once, and per source address in a window. Both are checked before the
 * caller is identified, because identifying it costs a `tailscale` process.
 */
export const MAX_IN_FLIGHT = 8
export const SOURCE_WINDOW_MS = 10_000
export const SOURCE_MAX_PER_WINDOW = 10
/**
 * The wait a "busy" answer suggests: requests in flight finish within seconds. Every refusal
 * for load (`busy`, `rate-limited`) names this plugin and says how long to wait (`retryAfterMs`),
 * so the asking peer reads it as "ask again soon", not as "Tailnet Pair is missing".
 */
export const BUSY_RETRY_MS = 2_000

export type BeaconCaller = {
	node: TailnetNode
	trusted: boolean
	/** Approved here, or autoApprove is on. */
	approved: boolean
	ignored: boolean
	/** Whether this machine has saved the caller; null when unknown. */
	pairedWithYou: boolean | null
}

export type BeaconDeps = {
	/** The trusted-or-not peer behind a Tailscale address, or null when it is not a known peer. */
	identify(remoteIp: string): Promise<BeaconCaller | null>
	/**
	 * The same caller judged by the policy in force right now, without running anything; null
	 * when it is no longer a known peer. Called again before a link is made and before it is sent,
	 * so turning pairing off, Ignore or a settings change wins over a request already in flight.
	 */
	recheck(nodeId: string): BeaconCaller | null
	/** Pairing is on and the worker is running. */
	isActive(): boolean
	/** Addresses a caller may ask a link for: this machine's MagicDNS name and Tailscale IPs. */
	ownAddresses(): readonly string[]
	/** An access link for this Orca that dials `address`, made for the peer `nodeId`. */
	mintLink(address: string, nodeId: string): Promise<string>
	/** A trusted peer that is not approved asked to pair. */
	onPairRequest(caller: BeaconCaller): void
	/** A link was handed to an approved peer. */
	onLinkServed(caller: BeaconCaller): void
	runtimeId(): string | null
	log(message: string): void
	now(): number
	/** Tests only: accept callers whose address is not a Tailscale one. */
	allowNonTailnetSources?: boolean
}

/** Still allowed to receive a link: known, trusted, approved and not ignored, by current policy. */
function mayReceiveLink(caller: BeaconCaller | null): caller is BeaconCaller {
	return !!caller && caller.trusted && caller.approved && !caller.ignored
}

type Json = Record<string, unknown>

function send(res: ServerResponse, status: number, body: Json): void {
	if (res.headersSent) {
		return
	}
	const text = JSON.stringify(body)
	res.writeHead(status, {
		'content-type': 'application/json; charset=utf-8',
		'cache-control': 'no-store',
		connection: 'close',
		'content-length': Buffer.byteLength(text, 'utf8')
	})
	res.end(text)
}

function header(req: IncomingMessage, name: string): string {
	const value = req.headers[name]
	return Array.isArray(value) ? value.join(',') : (value ?? '')
}

/** The host part of a Host header: `[fd7a::1]:6767` -> `fd7a::1`, `host-a.x.ts.net:6767` -> name. */
export function hostHeaderName(value: string): string {
	const v = value.trim()
	if (v.startsWith('[')) {
		const end = v.indexOf(']')
		return end === -1 ? '' : normalizeHost(v.slice(1, end))
	}
	const colons = v.split(':').length - 1
	return normalizeHost(colons === 1 ? v.slice(0, v.indexOf(':')) : v)
}

/** A browser sent this: it carries Origin or fetch metadata, which our own client never does. */
export function looksLikeBrowser(req: IncomingMessage): boolean {
	return (
		header(req, 'origin') !== '' ||
		header(req, 'sec-fetch-mode') !== '' ||
		header(req, 'sec-fetch-site') !== '' ||
		header(req, 'sec-fetch-dest') !== ''
	)
}

function readBody(req: IncomingMessage): Promise<string | null> {
	return new Promise((resolve) => {
		let size = 0
		const chunks: string[] = []
		let done = false
		const finish = (value: string | null) => {
			if (!done) {
				done = true
				resolve(value)
			}
		}
		req.setEncoding('utf8')
		req.on('data', (chunk) => {
			const text = typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8')
			size += text.length
			if (size > MAX_BODY_BYTES) {
				finish(null)
				req.destroy()
				return
			}
			chunks.push(text)
		})
		req.on('end', () => finish(chunks.join('')))
		req.on('error', () => finish(null))
		req.on('aborted', () => finish(null))
	})
}

export function createBeaconHandler(deps: BeaconDeps): (req: IncomingMessage, res: ServerResponse) => void {
	const mints = new Map<string, number[]>()
	const refusedLogged = new Map<string, number>()
	const sources = new Map<string, { start: number; count: number }>()
	let inFlight = 0

	/** Count a request from `remote`: 0 when it may go on, else how long until its window resets. */
	const sourceWaitMs = (remote: string, now: number): number => {
		const entry = sources.get(remote)
		if (!entry || now - entry.start >= SOURCE_WINDOW_MS) {
			if (sources.size > 1024) {
				// Keep the table bounded; stale windows carry no state worth keeping.
				for (const [key, value] of sources) {
					if (now - value.start >= SOURCE_WINDOW_MS) {
						sources.delete(key)
					}
				}
			}
			sources.set(remote, { start: now, count: 1 })
			return 0
		}
		entry.count += 1
		return entry.count <= SOURCE_MAX_PER_WINDOW ? 0 : entry.start + SOURCE_WINDOW_MS - now
	}

	/** 0 when `peerId` may have a link now, else how long until it may. */
	const mintWaitMs = (peerId: string, now: number): number => {
		const recent = (mints.get(peerId) ?? []).filter((t) => now - t < HOUR_MS)
		mints.set(peerId, recent)
		let wait = 0
		const last = recent[recent.length - 1]
		if (last !== undefined) {
			wait = last + MINT_MIN_INTERVAL_MS - now
		}
		if (recent.length >= MINT_MAX_PER_HOUR) {
			wait = Math.max(wait, recent[recent.length - MINT_MAX_PER_HOUR] + HOUR_MS - now)
		}
		return Math.max(0, wait)
	}

	const logRefusal = (caller: BeaconCaller | null, remote: string, why: string) => {
		const key = caller?.node.id ?? remote
		const now = deps.now()
		const last = refusedLogged.get(key)
		if (last !== undefined && now - last < 60 * 60 * 1000) {
			return
		}
		refusedLogged.set(key, now)
		deps.log(`refused a pairing request from ${caller?.node.name ?? remote}: ${why}`)
	}

	const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
		if (!deps.isActive()) {
			send(res, 503, { status: 'unavailable', reason: 'pairing is turned off on this machine' })
			return
		}
		const remote = normalizeRemoteAddress(req.socket.remoteAddress)
		const path = (req.url ?? '').split('?')[0]
		const isHello = req.method === 'GET' && path === '/v1/hello'
		const isPair = req.method === 'POST' && path === '/v1/pair'
		if (!isTailscaleIp(remote) && !deps.allowNonTailnetSources) {
			send(res, 403, { status: 'refused' })
			return
		}
		const host = hostHeaderName(header(req, 'host'))
		const own = deps.ownAddresses().map((a) => normalizeHost(a))
		const hostOk = own.includes(host) || (deps.allowNonTailnetSources === true && isLoopback(host))
		if (looksLikeBrowser(req) || !hostOk) {
			logRefusal(null, remote, looksLikeBrowser(req) ? 'sent by a web browser' : 'addressed to another host name')
			send(res, 403, { status: 'refused' })
			return
		}
		if (!isHello && !isPair) {
			send(res, 404, { status: 'not-found' })
			return
		}
		// Cheap limits before identification, which runs `tailscale` processes.
		const sourceWait = sourceWaitMs(remote, deps.now())
		if (sourceWait > 0) {
			send(res, 429, { app: BEACON_APP, status: 'rate-limited', retryAfterMs: sourceWait })
			return
		}
		if (inFlight >= MAX_IN_FLIGHT) {
			send(res, 503, { app: BEACON_APP, status: 'busy', retryAfterMs: BUSY_RETRY_MS })
			return
		}
		inFlight += 1
		try {
			await handleIdentified(req, res, remote, isHello, own)
		} finally {
			inFlight -= 1
		}
	}

	const handleIdentified = async (
		req: IncomingMessage,
		res: ServerResponse,
		remote: string,
		isHello: boolean,
		own: string[]
	): Promise<void> => {
		const caller = await deps.identify(remote)
		if (!caller) {
			logRefusal(null, remote, 'not a known tailnet peer')
			send(res, 403, { status: 'refused' })
			return
		}
		if (!caller.trusted || caller.ignored) {
			logRefusal(caller, remote, caller.ignored ? 'ignored on this machine' : 'not trusted by this machine')
			send(res, 403, { status: 'refused' })
			return
		}
		if (isHello) {
			send(res, 200, {
				app: BEACON_APP,
				protocol: BEACON_PROTOCOL,
				version: PLUGIN_VERSION,
				runtimeId: deps.runtimeId(),
				approvedYou: caller.approved,
				pairedWithYou: caller.pairedWithYou
			})
			return
		}
		if (!/^application\/json\b/i.test(header(req, 'content-type'))) {
			send(res, 415, { status: 'error', reason: 'send the request as application/json' })
			return
		}
		const raw = await readBody(req)
		if (raw === null) {
			send(res, 413, { status: 'error', reason: 'request too large' })
			return
		}
		let body: Json = {}
		try {
			const parsed: unknown = JSON.parse(raw)
			body = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Json) : {}
		} catch {
			send(res, 400, { status: 'error', reason: 'request is not JSON' })
			return
		}
		if (body.protocol !== BEACON_PROTOCOL) {
			send(res, 400, { status: 'error', reason: `this machine speaks protocol ${BEACON_PROTOCOL}` })
			return
		}
		const address = typeof body.address === 'string' ? normalizeHost(body.address) : ''
		if (!address || !own.includes(address)) {
			send(res, 400, { status: 'error', reason: 'that address is not one of this machine\'s tailnet addresses' })
			return
		}
		// The body took time to arrive: judge the caller again by the policy in force now.
		const current = deps.isActive() ? deps.recheck(caller.node.id) : null
		if (!current || !current.trusted || current.ignored) {
			logRefusal(caller, remote, 'no longer allowed on this machine')
			send(res, 403, { status: 'refused' })
			return
		}
		if (!current.approved) {
			deps.onPairRequest(current)
			send(res, 403, { status: 'pending-approval' })
			return
		}
		const now = deps.now()
		const mintWait = mintWaitMs(current.node.id, now)
		if (mintWait > 0) {
			send(res, 429, { app: BEACON_APP, status: 'rate-limited', retryAfterMs: mintWait })
			return
		}
		mints.get(current.node.id)?.push(now)
		let link: string
		try {
			link = await deps.mintLink(address, current.node.id)
		} catch (error) {
			const reason = safeMessage(error instanceof Error ? error.message : String(error), 200)
			deps.log(`could not create an access link for ${current.node.name}: ${reason}`)
			send(res, 503, { status: 'unavailable', reason })
			return
		}
		// Making the link took time too: never deliver it to a caller who lost approval meanwhile.
		const final = deps.isActive() ? deps.recheck(current.node.id) : null
		if (!mayReceiveLink(final)) {
			logRefusal(current, remote, 'approval withdrawn while its link was being made')
			send(res, 403, { status: 'refused' })
			return
		}
		send(res, 200, { status: 'ok', pairingUrl: link })
		deps.onLinkServed(final)
	}

	return (req, res) => {
		handle(req, res).catch((error: unknown) => {
			deps.log(`beacon request failed: ${safeMessage(error instanceof Error ? error.message : String(error))}`)
			send(res, 500, { status: 'error', reason: 'internal error' })
		})
	}
}

export type BeaconListener = {
	port: number
	/** Addresses actually listening. */
	addresses: string[]
	/** One line per address that could not be bound. */
	errors: string[]
	close(): Promise<void>
}

function listenOne(
	handler: (req: IncomingMessage, res: ServerResponse) => void,
	host: string,
	port: number
): Promise<Server> {
	return new Promise((resolve, reject) => {
		const server = createServer(handler)
		server.requestTimeout = 10_000
		server.headersTimeout = 5_000
		server.keepAliveTimeout = 1_000
		server.maxHeadersCount = 32
		// Open sockets are bounded too, not just the requests the handler is working on.
		server.maxConnections = 64
		const onError = (error: Error & { code?: string }) => reject(error)
		server.once('error', onError)
		server.listen({ host, port, exclusive: true }, () => {
			server.removeListener('error', onError)
			server.on('error', () => {
				// A listening server's later errors (a reset socket) are not fatal.
			})
			resolve(server)
		})
	})
}

function closeServer(server: Server): Promise<void> {
	return new Promise((resolve) => {
		server.close(() => resolve())
		server.closeAllConnections?.()
	})
}

/** Listen on each address (normally this machine's Tailscale IPv4 and IPv6) and nowhere else. */
export async function startBeacon(
	handler: (req: IncomingMessage, res: ServerResponse) => void,
	addresses: readonly string[],
	port: number
): Promise<BeaconListener> {
	const servers: Server[] = []
	const bound: string[] = []
	const errors: string[] = []
	for (const address of addresses) {
		try {
			servers.push(await listenOne(handler, address, port))
			bound.push(address)
		} catch (error) {
			const code = (error as { code?: string }).code ?? 'error'
			errors.push(
				code === 'EADDRINUSE'
					? `port ${port} is already in use on ${address}`
					: `cannot listen on ${address}:${port} (${code})`
			)
		}
	}
	return {
		port,
		addresses: bound,
		errors,
		close: async () => {
			await Promise.all(servers.map((s) => closeServer(s)))
		}
	}
}
