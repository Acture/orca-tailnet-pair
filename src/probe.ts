// Network probes, each with a short timeout: is a port open, does a MagicDNS name resolve to the
// peer, and the client side of the beacon protocol (hello, link request).
import { promises as dns } from 'node:dns'
import { request } from 'node:http'
import { connect } from 'node:net'
import { BEACON_PROTOCOL } from './protocol.ts'
import { normalizeHost } from './net-util.ts'
import { safeMessage } from './secrets.ts'

export const BEACON_APP = 'orca-tailnet-pair'
const MAX_RESPONSE_BYTES = 16 * 1024

export type TcpProbe = { open: boolean; latencyMs: number | null }

export function probeTcp(host: string, port: number, timeoutMs: number): Promise<TcpProbe> {
	return new Promise((resolve) => {
		const started = performance.now()
		let settled = false
		const socket = connect({ host, port })
		const done = (open: boolean) => {
			if (settled) {
				return
			}
			settled = true
			clearTimeout(timer)
			socket.destroy()
			resolve({ open, latencyMs: open ? Math.max(0, Math.round(performance.now() - started)) : null })
		}
		const timer = setTimeout(() => done(false), timeoutMs)
		socket.once('connect', () => done(true))
		// `on`, not `once`: a late second error after we settled must not go unhandled.
		socket.on('error', () => done(false))
	})
}

/** Whether `name` resolves, through this machine's resolver, to one of `expected`. */
export async function resolvesTo(name: string, expected: readonly string[], timeoutMs: number): Promise<boolean> {
	const want = new Set(expected.map((a) => normalizeHost(a)))
	let timer: ReturnType<typeof setTimeout> | undefined
	try {
		const lookup = dns.lookup(name, { all: true })
		const timeout = new Promise<null>((resolve) => {
			timer = setTimeout(() => resolve(null), timeoutMs)
		})
		const answers = await Promise.race([lookup, timeout])
		return !!answers && answers.some((a) => want.has(normalizeHost(a.address)))
	} catch {
		return false
	} finally {
		clearTimeout(timer)
	}
}

type HttpAnswer = { status: number; json: unknown } | { status: 0; error: 'refused' | 'timeout' | 'failed' }

/** One JSON request to a peer's beacon, by IP. Responses over 16 KiB are dropped. */
export function httpJson(
	host: string,
	port: number,
	method: 'GET' | 'POST',
	path: string,
	body: unknown,
	timeoutMs: number
): Promise<HttpAnswer> {
	return new Promise((resolve) => {
		let settled = false
		const finish = (answer: HttpAnswer) => {
			if (!settled) {
				settled = true
				clearTimeout(timer)
				resolve(answer)
			}
		}
		const payload = body === undefined ? undefined : JSON.stringify(body)
		const req = request({
			host,
			port,
			path,
			method,
			agent: false,
			headers: {
				accept: 'application/json',
				...(payload === undefined
					? {}
					: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload, 'utf8') })
			}
		})
		const timer = setTimeout(() => {
			req.destroy()
			finish({ status: 0, error: 'timeout' })
		}, timeoutMs)
		req.on('error', (error) => {
			finish({ status: 0, error: error.code === 'ECONNREFUSED' ? 'refused' : 'failed' })
		})
		req.on('response', (res) => {
			const chunks: string[] = []
			let size = 0
			res.setEncoding('utf8')
			res.on('data', (chunk) => {
				const text = typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8')
				size += text.length
				if (size > MAX_RESPONSE_BYTES) {
					req.destroy()
					finish({ status: 0, error: 'failed' })
					return
				}
				chunks.push(text)
			})
			res.on('end', () => {
				let json: unknown = null
				try {
					json = JSON.parse(chunks.join(''))
				} catch {
					json = null
				}
				finish({ status: res.statusCode ?? 0, json })
			})
			res.on('error', () => finish({ status: 0, error: 'failed' }))
		})
		if (payload !== undefined) {
			req.write(payload)
		}
		req.end()
	})
}

export type Hello = {
	version: string
	runtimeId: string | null
	approvedYou: boolean
	pairedWithYou: boolean | null
}

export type HelloResult =
	| { kind: 'ok'; hello: Hello }
	/** The plugin runs there but does not trust this machine. */
	| { kind: 'refused' }
	/** The plugin runs there but speaks another protocol version. */
	| { kind: 'incompatible'; version: string | null }
	/** The plugin runs there but turned this request away under load; ask again later. */
	| { kind: 'busy'; retryAfterMs: number | null }
	/** Nothing (or something else) answers on the pairing port. */
	| { kind: 'absent' }

function record(value: unknown): Record<string, unknown> {
	return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
}

/** The longest wait a peer may ask for; anything longer is read as this. */
const MAX_RETRY_AFTER_MS = 2 * 60 * 60 * 1000

/** How long the peer asked this machine to wait before asking again, when it said. */
function retryAfterMs(json: Record<string, unknown>): number | null {
	const value = json.retryAfterMs
	return typeof value === 'number' && Number.isFinite(value) && value >= 0
		? Math.min(Math.ceil(value), MAX_RETRY_AFTER_MS)
		: null
}

/** The beacon turned the request away under load: too many at once, or too many from here. */
function turnedAway(status: number, json: Record<string, unknown>): boolean {
	return (status === 503 && json.status === 'busy') || (status === 429 && json.status === 'rate-limited')
}

export async function fetchHello(ip: string, port: number, timeoutMs: number): Promise<HelloResult> {
	const answer = await httpJson(ip, port, 'GET', '/v1/hello', undefined, timeoutMs)
	if (answer.status === 0) {
		return { kind: 'absent' }
	}
	const json = record('json' in answer ? answer.json : null)
	if (answer.status === 403 && json.status === 'refused') {
		return { kind: 'refused' }
	}
	if (turnedAway(answer.status, json)) {
		return { kind: 'busy', retryAfterMs: retryAfterMs(json) }
	}
	if (answer.status !== 200 || json.app !== BEACON_APP) {
		return { kind: 'absent' }
	}
	const version = typeof json.version === 'string' ? json.version.slice(0, 32) : null
	if (json.protocol !== BEACON_PROTOCOL) {
		return { kind: 'incompatible', version }
	}
	return {
		kind: 'ok',
		hello: {
			version: version ?? 'unknown',
			runtimeId: typeof json.runtimeId === 'string' ? json.runtimeId.slice(0, 128) : null,
			approvedYou: json.approvedYou === true,
			pairedWithYou: typeof json.pairedWithYou === 'boolean' ? json.pairedWithYou : null
		}
	}
}

export type LinkResult =
	/** `link` is an access link: use it at once, never log or keep it. */
	| { kind: 'ok'; link: string }
	| { kind: 'pending' }
	| { kind: 'refused'; reason: string }
	/** The peer allows one link every few seconds and a few an hour; `retryAfterMs` says when. */
	| { kind: 'rate-limited'; retryAfterMs: number | null }
	/** The peer had too many requests in flight to take this one. */
	| { kind: 'busy'; retryAfterMs: number | null }
	| { kind: 'unavailable'; reason: string }
	| { kind: 'error'; reason: string }

/** Ask a peer for an access link that dials `address` (its MagicDNS name or Tailscale IP). */
export async function requestLink(ip: string, port: number, address: string, timeoutMs: number): Promise<LinkResult> {
	const answer = await httpJson(ip, port, 'POST', '/v1/pair', { protocol: BEACON_PROTOCOL, address }, timeoutMs)
	if (answer.status === 0) {
		return { kind: 'error', reason: `the peer's pairing port did not answer (${'error' in answer ? answer.error : 'failed'})` }
	}
	const json = record('json' in answer ? answer.json : null)
	const reason = typeof json.reason === 'string' ? safeMessage(json.reason, 160) : ''
	switch (json.status) {
		case 'ok':
			return typeof json.pairingUrl === 'string'
				? { kind: 'ok', link: json.pairingUrl }
				: { kind: 'error', reason: 'the peer answered without an access link' }
		case 'pending-approval':
			return { kind: 'pending' }
		case 'refused':
			return { kind: 'refused', reason: reason || 'the peer does not trust this machine' }
		case 'rate-limited':
			return { kind: 'rate-limited', retryAfterMs: retryAfterMs(json) }
		case 'busy':
			return { kind: 'busy', retryAfterMs: retryAfterMs(json) }
		case 'unavailable':
			return { kind: 'unavailable', reason: reason || 'pairing is unavailable on the peer' }
		default:
			return { kind: 'error', reason: reason || `the peer answered HTTP ${answer.status}` }
	}
}
