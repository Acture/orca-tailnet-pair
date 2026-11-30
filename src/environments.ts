// Which saved Orca environment belongs to which tailnet peer, and whether its address still
// reaches it. Pure: the worker feeds it `orca environment list` and `tailscale status`.
import type { AddressState } from './protocol.ts'
import type { OrcaEnvironment } from './orca-cli.ts'
import { endpointHost, firstLabel, isMagicDnsName, isTailscaleIp, normalizeHost } from './net-util.ts'
import type { KnownAs, PairingRecord, PeerAddresses } from './state.ts'
import type { TailnetNode } from './tailscale.ts'

export type EnvMatch = {
	env: OrcaEnvironment
	host: string
	addressState: AddressState
	/**
	 * How the environment was tied to the peer, strongest first:
	 * - `record`: this plugin saved it from the peer's own link;
	 * - `known`: Orca refused to save the peer's link as a second copy of this entry. Orca compares
	 *   the server key the link presents; it does not prove the peer holds that key. Only a peer
	 *   approved here can send a link, and approval already gives it full access to this machine;
	 * - `address`: it dials the peer's current address;
	 * - `runtime`: the peer's self-reported runtime id (unverified);
	 * - `history`: an address this plugin saw the peer use before (unverified);
	 * - `name`: its name matches the peer (unverified).
	 */
	via: 'record' | 'known' | 'address' | 'runtime' | 'history' | 'name'
	/**
	 * True for `record`, `known` and `address`. An unverified match is never a reason to skip
	 * pairing, and never lets Repair remove anything until Orca confirms it holds the peer's key.
	 */
	verified: boolean
}

/**
 * Matches Orca itself tied to the peer, through the peer's own link, so Repair asks Orca nothing
 * more before removing them. `known` rests on the key the peer's link presents (see EnvMatch).
 */
export function keyVerified(match: Pick<EnvMatch, 'via'>): boolean {
	return match.via === 'record' || match.via === 'known'
}

/**
 * Whether this match means the peer is already saved here, so no new pairing is needed: a
 * verified match (working or stale), or an unverified one that is not stale. An unverified stale
 * match is only a guess and never holds pairing back.
 */
export function isSavedHereMatch(match: Pick<EnvMatch, 'verified' | 'addressState'>): boolean {
	return match.verified || match.addressState !== 'stale'
}

export type MatchContext = {
	self: TailnetNode | null
	/** Every peer Tailscale lists, online or not. */
	peers: readonly TailnetNode[]
	addresses: Readonly<Record<string, PeerAddresses>>
	pairings: Readonly<Record<string, PairingRecord>>
	/** Environment names Orca said a peer's server is already saved under, by peer id. */
	knownAs?: Readonly<Record<string, KnownAs>>
	/** Runtime ids peers reported in their hello, by peer id. */
	runtimeIds: Readonly<Record<string, string>>
}

const RANK: Record<AddressState, number> = { magicdns: 0, ip: 1, other: 2, stale: 3 }

export function addressStateFor(host: string, peer: TailnetNode): AddressState {
	const h = normalizeHost(host)
	if (peer.dnsName && (h === peer.dnsName || h === firstLabel(peer.dnsName))) {
		return 'magicdns'
	}
	if (peer.ips.includes(h)) {
		return 'ip'
	}
	return isTailscaleIp(h) || isMagicDnsName(h) ? 'stale' : 'other'
}

function addressOwners(peers: readonly TailnetNode[]): Map<string, string> {
	const owners = new Map<string, string>()
	const labels = new Map<string, string[]>()
	for (const peer of peers) {
		if (peer.dnsName) {
			owners.set(peer.dnsName, peer.id)
			const label = firstLabel(peer.dnsName)
			labels.set(label, [...(labels.get(label) ?? []), peer.id])
		}
		for (const ip of peer.ips) {
			owners.set(ip, peer.id)
		}
	}
	for (const [label, ids] of labels) {
		if (ids.length === 1 && !owners.has(label)) {
			owners.set(label, ids[0])
		}
	}
	return owners
}

function pastOwners(
	addresses: Readonly<Record<string, PeerAddresses>>,
	current: Map<string, string>
): Map<string, string> {
	const owners = new Map<string, string>()
	const ambiguous = new Set<string>()
	for (const [peerId, entry] of Object.entries(addresses)) {
		for (const address of [...entry.pastIps, ...entry.pastDnsNames]) {
			const key = normalizeHost(address)
			if (current.has(key)) {
				continue
			}
			const prior = owners.get(key)
			if (prior && prior !== peerId) {
				ambiguous.add(key)
			}
			owners.set(key, peerId)
		}
	}
	for (const key of ambiguous) {
		owners.delete(key)
	}
	return owners
}

function sameName(envName: string, peer: TailnetNode): boolean {
	const n = envName.trim().toLowerCase()
	return n.length > 0 && (n === peer.name || n === peer.hostName.toLowerCase() || n === peer.dnsName)
}

/** The best environment for each peer, keyed by peer id. Managed environments are never matched. */
export function matchEnvironments(
	environments: readonly OrcaEnvironment[],
	context: MatchContext
): Map<string, EnvMatch> {
	const byId = new Map(context.peers.map((p) => [p.id, p]))
	const current = addressOwners(context.peers)
	const past = pastOwners(context.addresses, current)
	const selfAddresses = new Set<string>(
		context.self ? [...context.self.ips, ...(context.self.dnsName ? [context.self.dnsName] : [])] : []
	)
	const recordOwner = new Map<string, string>()
	for (const [peerId, rec] of Object.entries(context.pairings)) {
		recordOwner.set(rec.envId, peerId)
	}
	// Orca matched these by the server key in the peer's link when it refused to save them twice:
	// the strongest tie there is for an environment whose address tells nothing (a tunnel, or a
	// re-added node). It outranks the current address so a node re-added under a new name keeps
	// its entry; the key is only claimed (see EnvMatch), which the README states.
	const knownOwner = new Map<string, string>()
	for (const [peerId, known] of Object.entries(context.knownAs ?? {})) {
		knownOwner.set(known.envName.trim().toLowerCase(), peerId)
	}
	const runtimeOwner = new Map<string, string>()
	for (const [peerId, runtimeId] of Object.entries(context.runtimeIds)) {
		runtimeOwner.set(runtimeId, peerId)
	}

	const best = new Map<string, EnvMatch>()
	for (const env of environments) {
		if (env.managed || !env.endpoint) {
			continue
		}
		const host = endpointHost(env.endpoint)
		if (!host || selfAddresses.has(host)) {
			continue
		}
		let peerId: string | undefined
		let via: EnvMatch['via'] = 'address'
		if (recordOwner.has(env.id)) {
			peerId = recordOwner.get(env.id)
			via = 'record'
		} else if (knownOwner.has(env.name.trim().toLowerCase())) {
			peerId = knownOwner.get(env.name.trim().toLowerCase())
			via = 'known'
		} else if (current.has(host)) {
			// Whoever holds the address now owns it; a peer's own claim never overrides that.
			peerId = current.get(host)
			via = 'address'
		} else if (env.runtimeId && runtimeOwner.has(env.runtimeId)) {
			peerId = runtimeOwner.get(env.runtimeId)
			via = 'runtime'
		} else if (past.has(host)) {
			peerId = past.get(host)
			via = 'history'
		} else if (isTailscaleIp(host) || isMagicDnsName(host)) {
			const named = context.peers.filter((p) => sameName(env.name, p))
			if (named.length === 1) {
				peerId = named[0].id
				via = 'name'
			}
		}
		const peer = peerId ? byId.get(peerId) : undefined
		if (!peer) {
			continue
		}
		const verified = via === 'record' || via === 'known' || via === 'address'
		const match: EnvMatch = { env, host, addressState: addressStateFor(host, peer), via, verified }
		const prior = best.get(peer.id)
		const better =
			!prior ||
			(match.verified && !prior.verified) ||
			(match.verified === prior.verified && RANK[match.addressState] < RANK[prior.addressState])
		if (better) {
			best.set(peer.id, match)
		}
	}
	return best
}

/** An environment name for a peer that no saved environment uses yet (Orca compares names case-insensitively). */
export function uniqueEnvironmentName(base: string, environments: readonly OrcaEnvironment[]): string {
	const clean = base.trim().replace(/\s+/g, ' ').slice(0, 64) || 'tailnet-peer'
	const safe = clean.toLowerCase() === 'local' ? `${clean}-peer` : clean
	const taken = new Set(environments.map((e) => e.name.trim().toLowerCase().normalize('NFC')))
	if (!taken.has(safe.toLowerCase())) {
		return safe
	}
	for (let i = 2; i < 100; i++) {
		const candidate = `${safe}-${i}`
		if (!taken.has(candidate.toLowerCase())) {
			return candidate
		}
	}
	return `${safe}-${Date.now()}`
}
