// What the plugin remembers across restarts, in its own storage. It holds decisions and the
// addresses peers have used, never an access link, token or key. Every change goes through a
// function here that returns a new object, so the worker can tell "changed" by comparing.
import type { TailnetNode } from './tailscale.ts'

export const STATE_KEY = 'state.v1'
/** Incoming requests nobody answered are forgotten after a week. */
export const REQUEST_TTL_MS = 7 * 24 * 60 * 60 * 1000
const MAX_PAST = 8

export type PeerDecision = { name: string; at: number }
export type PeerRequest = { name: string; firstAt: number; lastAt: number }
export type PeerAddresses = {
	name: string
	dnsName: string | null
	ips: string[]
	/** Addresses the peer had before, newest first: how a stale endpoint is recognized. */
	pastIps: string[]
	pastDnsNames: string[]
}
export type PairingRecord = { envId: string; envName: string; at: number }
export type KnownAs = { envName: string; at: number }

export type PersistedState = {
	version: 1
	approved: Record<string, PeerDecision>
	ignored: Record<string, PeerDecision>
	requests: Record<string, PeerRequest>
	addresses: Record<string, PeerAddresses>
	/** Environments this plugin saved, by peer id. */
	pairings: Record<string, PairingRecord>
	/** Peers Orca reported as already saved under another name (for example over a tunnel). */
	knownAs: Record<string, KnownAs>
}

export function emptyState(): PersistedState {
	return { version: 1, approved: {}, ignored: {}, requests: {}, addresses: {}, pairings: {}, knownAs: {} }
}

function record<T>(value: unknown, check: (item: unknown) => item is T): Record<string, T> {
	const out: Record<string, T> = {}
	if (value && typeof value === 'object' && !Array.isArray(value)) {
		for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
			if (key.length > 0 && key.length <= 128 && check(item)) {
				out[key] = item
			}
		}
	}
	return out
}

function isObject(item: unknown): item is Record<string, unknown> {
	return !!item && typeof item === 'object' && !Array.isArray(item)
}

const isDecision = (item: unknown): item is PeerDecision =>
	isObject(item) && typeof item.name === 'string' && typeof item.at === 'number'
const isRequest = (item: unknown): item is PeerRequest =>
	isObject(item) && typeof item.name === 'string' && typeof item.firstAt === 'number' && typeof item.lastAt === 'number'
const isStrings = (item: unknown): item is string[] => Array.isArray(item) && item.every((s) => typeof s === 'string')
const isAddresses = (item: unknown): item is PeerAddresses =>
	isObject(item) &&
	typeof item.name === 'string' &&
	(item.dnsName === null || typeof item.dnsName === 'string') &&
	isStrings(item.ips) &&
	isStrings(item.pastIps) &&
	isStrings(item.pastDnsNames)
const isPairing = (item: unknown): item is PairingRecord =>
	isObject(item) && typeof item.envId === 'string' && typeof item.envName === 'string' && typeof item.at === 'number'
const isKnownAs = (item: unknown): item is KnownAs =>
	isObject(item) && typeof item.envName === 'string' && typeof item.at === 'number'

/** Whatever storage held, as a valid state; unreadable parts are dropped. */
export function parseState(value: unknown): PersistedState {
	if (!isObject(value) || value.version !== 1) {
		return emptyState()
	}
	return {
		version: 1,
		approved: record(value.approved, isDecision),
		ignored: record(value.ignored, isDecision),
		requests: record(value.requests, isRequest),
		addresses: record(value.addresses, isAddresses),
		pairings: record(value.pairings, isPairing),
		knownAs: record(value.knownAs, isKnownAs)
	}
}

/** A stable string for comparing two states. */
export function stateKey(state: PersistedState): string {
	const sorted = (obj: Record<string, unknown>) =>
		Object.fromEntries(Object.keys(obj).sort().map((k) => [k, obj[k]]))
	return JSON.stringify({
		version: state.version,
		approved: sorted(state.approved),
		ignored: sorted(state.ignored),
		requests: sorted(state.requests),
		addresses: sorted(state.addresses),
		pairings: sorted(state.pairings),
		knownAs: sorted(state.knownAs)
	})
}

function without<T>(obj: Record<string, T>, key: string): Record<string, T> {
	if (!(key in obj)) {
		return obj
	}
	const { [key]: _removed, ...rest } = obj
	return rest
}

export function approve(state: PersistedState, peerId: string, name: string, now: number): PersistedState {
	return {
		...state,
		approved: { ...state.approved, [peerId]: { name, at: now } },
		ignored: without(state.ignored, peerId),
		requests: without(state.requests, peerId)
	}
}

export function ignore(state: PersistedState, peerId: string, name: string, now: number): PersistedState {
	return {
		...state,
		ignored: { ...state.ignored, [peerId]: { name, at: now } },
		approved: without(state.approved, peerId),
		requests: without(state.requests, peerId)
	}
}

export function unignore(state: PersistedState, peerId: string): PersistedState {
	return { ...state, ignored: without(state.ignored, peerId) }
}

/** A peer asked to pair. Repeats keep `firstAt`; `lastAt` moves at most once an hour. */
export function noteRequest(state: PersistedState, peerId: string, name: string, now: number): PersistedState {
	const existing = state.requests[peerId]
	if (existing && existing.name === name && now - existing.lastAt < 60 * 60 * 1000) {
		return state
	}
	return {
		...state,
		requests: { ...state.requests, [peerId]: { name, firstAt: existing?.firstAt ?? now, lastAt: now } }
	}
}

export function dropExpiredRequests(state: PersistedState, now: number): PersistedState {
	const expired = Object.entries(state.requests).filter(([, r]) => now - r.lastAt > REQUEST_TTL_MS)
	if (expired.length === 0) {
		return state
	}
	let requests = state.requests
	for (const [id] of expired) {
		requests = without(requests, id)
	}
	return { ...state, requests }
}

export function recordPairing(
	state: PersistedState,
	peerId: string,
	envId: string,
	envName: string,
	now: number
): PersistedState {
	return {
		...state,
		pairings: { ...state.pairings, [peerId]: { envId, envName, at: now } },
		knownAs: without(state.knownAs, peerId)
	}
}

export function forgetPairing(state: PersistedState, peerId: string): PersistedState {
	return { ...state, pairings: without(state.pairings, peerId) }
}

export function recordKnownAs(state: PersistedState, peerId: string, envName: string, now: number): PersistedState {
	const existing = state.knownAs[peerId]
	if (existing && existing.envName === envName) {
		return state
	}
	return { ...state, knownAs: { ...state.knownAs, [peerId]: { envName, at: now } } }
}

export function forgetKnownAs(state: PersistedState, peerId: string): PersistedState {
	return { ...state, knownAs: without(state.knownAs, peerId) }
}

function pushPast(past: string[], removed: string[]): string[] {
	if (removed.length === 0) {
		return past
	}
	return [...new Set([...removed, ...past])].slice(0, MAX_PAST)
}

/**
 * Remember the current addresses of `tracked` peers and the ones they gave up, and forget peers
 * that are no longer in the tailnet (`present`, when given). Only real changes produce a new
 * object, so an unchanged tailnet never causes a storage write.
 */
export function rememberAddresses(
	state: PersistedState,
	tracked: readonly TailnetNode[],
	present?: ReadonlySet<string>
): PersistedState {
	let addresses = state.addresses
	if (present) {
		for (const id of Object.keys(addresses)) {
			if (!present.has(id)) {
				const { [id]: _gone, ...rest } = addresses
				addresses = rest
			}
		}
	}
	for (const node of tracked) {
		const before = addresses[node.id]
		const ips = [...node.ips].sort()
		if (
			before &&
			before.name === node.name &&
			before.dnsName === node.dnsName &&
			before.ips.length === ips.length &&
			before.ips.every((ip, i) => ip === ips[i])
		) {
			continue
		}
		const removedIps = before ? before.ips.filter((ip) => !ips.includes(ip)) : []
		const removedNames = before?.dnsName && before.dnsName !== node.dnsName ? [before.dnsName] : []
		const next: PeerAddresses = {
			name: node.name,
			dnsName: node.dnsName,
			ips,
			pastIps: pushPast(before?.pastIps ?? [], removedIps).filter((ip) => !ips.includes(ip)),
			pastDnsNames: pushPast(before?.pastDnsNames ?? [], removedNames).filter((n) => n !== node.dnsName)
		}
		addresses = { ...addresses, [node.id]: next }
	}
	return addresses === state.addresses ? state : { ...state, addresses }
}
