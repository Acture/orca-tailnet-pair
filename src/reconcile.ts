// From one scan's inputs to what the panel shows and what to do next. Pure, so every status and
// button rule is unit-tested without a network.
import type { PluginConfig } from './config.ts'
import type { EnvMatch } from './environments.ts'
import type { HelloResult } from './probe.ts'
import type { PeerStatus, PeerView, TailnetSnapshot } from './protocol.ts'
import type { PersistedState } from './state.ts'
import { isMobileNode, type TailnetNode, type TailnetStatus } from './tailscale.ts'
import { decideTrust } from './trust.ts'

export type ProbeInfo = {
	/** The address to save the peer under: its MagicDNS name when that resolves here, else its IP. */
	address: string | null
	addressKind: 'magicdns' | 'ip' | null
	/** The Tailscale IP probes and the beacon dial. */
	dialIp: string | null
	orcaPortOpen: boolean | null
	latencyMs: number | null
	hello: HelloResult | null
	/**
	 * The peer turned this scan's hello away under load. `hello` is then the answer it gave the
	 * scan before, when there was one, so a busy peer never reads as gone.
	 */
	busy?: boolean
}

/** What the worker knows about a peer between scans; never persisted. */
export type PeerRuntime = {
	pairing: boolean
	/** The peer answered "pending approval" to our last link request. */
	waiting: boolean
	lastRequestAt: number
	lastError: string | null
	failures: number
	backoffUntil: number
}

export function newRuntime(): PeerRuntime {
	return { pairing: false, waiting: false, lastRequestAt: 0, lastError: null, failures: 0, backoffUntil: 0 }
}

export type ReconcileInput = {
	now: number
	config: PluginConfig
	status: TailnetStatus | null
	state: PersistedState
	probes: ReadonlyMap<string, ProbeInfo>
	matches: ReadonlyMap<string, EnvMatch>
	runtime: ReadonlyMap<string, PeerRuntime>
}

const ORDER: PeerStatus[] = [
	'needs-approval',
	'needs-repair',
	'error',
	'pairing',
	'waiting-for-peer',
	'busy',
	'paired',
	'orca-only',
	'no-orca',
	'ignored',
	'untrusted',
	'offline'
]

/** Delay before retrying a peer after `failures` failed attempts: 30 s doubling to 30 min. */
export function backoffMs(failures: number): number {
	return Math.min(30 * 60 * 1000, 30_000 * 2 ** Math.max(0, failures - 1))
}

function orcaState(probe: ProbeInfo | undefined): PeerView['orca'] {
	if (!probe) {
		return 'unknown'
	}
	const kind = probe.hello?.kind
	if (probe.orcaPortOpen === true || (kind !== undefined && kind !== 'absent')) {
		return 'yes'
	}
	if (probe.orcaPortOpen === false && (kind === 'absent' || kind === undefined)) {
		return 'no'
	}
	return 'unknown'
}

/**
 * Whether a saved environment still calls for Repair: its address is out of date, or it works by
 * IP while the peer's MagicDNS name now resolves here. Only for a verified match: Repair removes it.
 */
export function needsRepair(
	match: Pick<EnvMatch, 'verified' | 'addressState'>,
	probe: Pick<ProbeInfo, 'addressKind'> | undefined
): boolean {
	return match.verified && (match.addressState === 'stale' || (match.addressState === 'ip' && probe?.addressKind === 'magicdns'))
}

function viewFor(node: TailnetNode, input: ReconcileInput): PeerView {
	const { config, state } = input
	const trust = decideTrust(node, input.status?.self ?? null, config)
	const ignored = !!state.ignored[node.id]
	const approved = !!state.approved[node.id] || (config.autoApprove && trust.trusted)
	const probe = input.probes.get(node.id)
	const hello = probe?.hello ?? null
	const match = input.matches.get(node.id) ?? null
	const knownAs = state.knownAs[node.id] ?? null
	const rt = input.runtime.get(node.id)
	const request = state.requests[node.id] ?? null
	const pluginPresent = hello?.kind === 'ok'
	const pluginBusy = hello?.kind === 'busy' || probe?.busy === true
	const orca = orcaState(probe)
	const port = config.beaconPort

	// This machine already has the peer: a verified match, or an unverified one that is not stale
	// (a tunnel the peer's runtime id points at). An unverified stale match is only a guess: it
	// never stops pairing, and pairing itself lets Orca say whether it is the same server.
	const savedHere = (!!match && (match.verified || match.addressState !== 'stale')) || !!knownAs
	const guess = match && !match.verified && match.addressState === 'stale' ? match : null
	const guessNote = guess
		? ` It may already be saved as ${guess.env.name} with an old address; pairing checks that with Orca.`
		: ''
	const savedName = match?.env.name ?? knownAs?.envName ?? node.name
	// The peer says it has not saved this machine. It asks for a link only once it approved this
	// machine, and gets one only once this machine approved it.
	const peerLacksUs = hello?.kind === 'ok' && hello.hello.pairedWithYou === false
	const staleHere = !!match && match.verified && match.addressState === 'stale'
	const backNote =
		approved && peerLacksUs
			? ` ${node.name} has not saved this machine yet: press Pair for this machine in Tailnet Pair on ${node.name}.`
			: ''

	let status: PeerStatus
	let message: string
	if (!node.online) {
		status = 'offline'
		message = match ? `Offline. Saved as ${match.env.name}.` : 'Offline.'
	} else if (!trust.trusted) {
		status = 'untrusted'
		message = `Not trusted: ${trust.reason}.`
	} else if (ignored) {
		status = 'ignored'
		message = 'Ignored on this machine: never paired, and its requests are refused.'
	} else if (rt?.pairing) {
		status = 'pairing'
		message = match?.verified ? `Re-pairing ${match.env.name}…` : 'Pairing…'
	} else if (request && !approved) {
		// Whether or not this machine saved the peer, it asks for access to this machine.
		status = 'needs-approval'
		message = savedHere
			? `Saved here as ${match?.env.name ?? knownAs?.envName}. ${node.name} asked to pair with this machine too: press Pair to approve.`
			: pluginPresent || pluginBusy
				? `${node.name} asked to pair with this machine. Press Pair to approve.${guessNote}`
				: `${node.name} asked to pair, but its pairing port does not answer from here. Approving lets it pair with this machine.`
	} else if (savedHere && !approved && peerLacksUs && !staleHere) {
		// Saved one way only, typically by an earlier manual pairing. Nothing asks for the other
		// direction until this machine approves the peer, so ask the person here.
		status = 'needs-approval'
		message = `Saved here as ${savedName}, but ${node.name} has not saved this machine. Press Pair to let ${node.name} pair with this machine too.`
	} else if (match && match.verified && match.addressState !== 'stale') {
		status = 'paired'
		message =
			(match.addressState === 'magicdns'
				? `Saved as ${match.env.name} by MagicDNS name.`
				: match.addressState === 'ip'
					? `Saved as ${match.env.name} by IP ${match.host}; it breaks if that IP changes.`
					: `Saved as ${match.env.name} through ${match.host}.`) + backNote
	} else if (match && match.verified) {
		status = 'needs-repair'
		message = `${match.env.name} still points at ${match.host}, an old address of ${node.name}. Repair re-pairs it.`
	} else if (match && !guess) {
		status = 'paired'
		message = `Probably saved as ${match.env.name} through ${match.host} (going by the runtime id ${node.name} reports; not verified).${backNote}`
	} else if (knownAs) {
		status = 'paired'
		message = `Orca already has this server saved as ${knownAs.envName}.${backNote}`
	} else if (rt?.lastError && !rt.waiting) {
		status = 'error'
		message = rt.lastError
	} else if (hello?.kind === 'refused') {
		status = 'error'
		message = `${node.name} runs Tailnet Pair but does not trust this machine. Check its trust settings.`
	} else if (hello?.kind === 'incompatible') {
		status = 'error'
		message = `${node.name} runs Tailnet Pair ${hello.version ?? '(unknown version)'}, which speaks another protocol. Update both machines.`
	} else if (hello?.kind === 'busy') {
		status = 'busy'
		message = `Tailnet Pair on ${node.name} was too busy to answer this time. It is asked again on the next scan.`
	} else if (!pluginPresent) {
		if (orca === 'yes') {
			status = 'orca-only'
			message = `Orca runs there, but Tailnet Pair does not answer on port ${port}. Install it there to pair automatically.`
		} else {
			status = 'no-orca'
			message = probe ? 'No Orca found.' : 'Not probed yet.'
		}
	} else if (!approved) {
		status = 'needs-approval'
		message = `Orca with Tailnet Pair found. Press Pair to approve ${node.name}.${guessNote}`
	} else if (rt?.waiting) {
		status = 'waiting-for-peer'
		message = `Approved here. Waiting for ${node.name} to approve this machine in its Tailnet Pair panel.`
	} else {
		status = 'pairing'
		message = guess ? `Pairing; checking with Orca whether ${guess.env.name} is this server…` : 'Pairing…'
	}

	const actionable = node.online && trust.trusted && !ignored && !rt?.pairing
	// Approval is permission for the peer to pair with this machine; it does not depend on
	// whether this machine already saved the peer.
	const canApprove = actionable && !approved && (pluginPresent || !!request)
	const canPair =
		actionable && approved && pluginPresent && !savedHere && (status === 'error' || status === 'waiting-for-peer')
	// Repair removes an environment, so it is offered only for one known to be this peer's.
	const canRepair = actionable && pluginPresent && !!match && needsRepair(match, probe)

	return {
		id: node.id,
		name: node.name,
		dnsName: node.dnsName,
		ips: node.ips,
		os: node.os,
		online: node.online,
		lastSeen: node.online ? null : node.lastSeen,
		trusted: trust.trusted,
		trustReason: trust.reason,
		orca,
		orcaPortOpen: probe?.orcaPortOpen ?? null,
		pluginVersion: hello?.kind === 'ok' ? hello.hello.version : null,
		pluginRefusesUs: hello?.kind === 'refused',
		pluginBusy,
		latencyMs: probe?.latencyMs ?? null,
		address: probe?.address ?? null,
		addressKind: probe?.addressKind ?? null,
		approved,
		ignored,
		requestedAt: request && !approved ? request.firstAt : null,
		environment: match
			? {
					id: match.env.id,
					name: match.env.name,
					endpoint: match.env.endpoint ?? '',
					host: match.host,
					addressState: match.addressState,
					verified: match.verified
				}
			: null,
		peerHasUs: hello?.kind === 'ok' ? hello.hello.pairedWithYou : null,
		peerApprovedUs: hello?.kind === 'ok' ? hello.hello.approvedYou : null,
		status,
		message,
		lastError: rt?.lastError ?? null,
		canApprove,
		canPair,
		canRepair,
		canIgnore: trust.trusted && !ignored
	}
}

/** Whether the view shows this machine already has the peer saved (so no new pairing is needed). */
export function isSavedHere(view: Pick<PeerView, 'environment'>, knownAs: boolean): boolean {
	const env = view.environment
	return knownAs || (!!env && (env.verified || env.addressState !== 'stale'))
}

export function buildPeerViews(input: ReconcileInput): PeerView[] {
	// Phones and TVs are left out unless the person asked to see them.
	const nodes = (input.status?.peers ?? []).filter((node) => input.config.includeMobileNodes || !isMobileNode(node))
	const views = nodes.map((node) => viewFor(node, input))
	return views.sort(
		(a, b) => ORDER.indexOf(a.status) - ORDER.indexOf(b.status) || a.name.localeCompare(b.name) || a.id.localeCompare(b.id)
	)
}

/**
 * Peers to ask for a link now: trusted, approved, running the plugin, not saved here yet (an
 * unverified guess does not count), not backing off.
 */
export function pairCandidates(views: readonly PeerView[], input: ReconcileInput): string[] {
	const out: string[] = []
	for (const view of views) {
		if (!view.online || !view.trusted || view.ignored || !view.approved) {
			continue
		}
		if (view.pluginVersion === null || isSavedHere(view, !!input.state.knownAs[view.id])) {
			continue
		}
		const rt = input.runtime.get(view.id)
		if (rt?.pairing || (rt && input.now < rt.backoffUntil)) {
			continue
		}
		// While the peer says it has not approved us, ask again only every ten minutes.
		if (rt?.waiting && view.peerApprovedUs === false && input.now - rt.lastRequestAt < 10 * 60 * 1000) {
			continue
		}
		out.push(view.id)
	}
	return out
}

export function countPeers(views: readonly PeerView[]): TailnetSnapshot['counts'] {
	return {
		peers: views.length,
		orca: views.filter((v) => v.orca === 'yes').length,
		paired: views.filter((v) => v.status === 'paired').length,
		needsApproval: views.filter((v) => v.status === 'needs-approval').length,
		needsRepair: views.filter((v) => v.status === 'needs-repair').length,
		waiting: views.filter((v) => v.status === 'waiting-for-peer').length,
		errors: views.filter((v) => v.status === 'error').length
	}
}

export type StatusBarProps = {
	id: string
	text: string
	icon: 'link' | 'globe' | 'warning' | 'error' | 'check' | 'pause'
	tone: 'neutral' | 'accent' | 'success' | 'warning' | 'danger'
	tooltip: string
}

export const STATUS_BAR_ID = 'tailnet-status'

export function statusBarProps(snapshot: TailnetSnapshot): StatusBarProps {
	const c = snapshot.counts
	const base = { id: STATUS_BAR_ID }
	const tip = (summary: string) => `Tailnet Pair: ${summary}. Click to scan now.`
	if (!snapshot.enabled) {
		return { ...base, text: 'Tailnet: off', icon: 'pause', tone: 'neutral', tooltip: tip('turned off in settings') }
	}
	const ts = snapshot.tailscale
	if (ts.state === 'missing' || ts.state === 'error') {
		return { ...base, text: 'Tailnet: error', icon: 'error', tone: 'danger', tooltip: tip(ts.message) }
	}
	if (ts.state === 'stopped' || ts.state === 'needs-login') {
		return { ...base, text: 'Tailnet: offline', icon: 'warning', tone: 'warning', tooltip: tip(ts.message) }
	}
	if (snapshot.orcaCli.ok === false) {
		return { ...base, text: 'Tailnet: error', icon: 'error', tone: 'danger', tooltip: tip(snapshot.orcaCli.message) }
	}
	const parts: string[] = []
	if (c.paired > 0) parts.push(`${c.paired} paired`)
	if (c.needsApproval > 0) parts.push(`${c.needsApproval} to approve`)
	if (c.needsRepair > 0) parts.push(`${c.needsRepair} to repair`)
	if (c.waiting > 0) parts.push(`${c.waiting} waiting on the peer`)
	if (c.errors > 0) parts.push(`${c.errors} with a problem`)
	const summary = parts.length > 0 ? parts.join(', ') : c.orca > 0 ? `${c.orca} Orca found` : 'no Orca peers found'
	if (c.needsApproval > 0) {
		return { ...base, text: `Tailnet: ${c.needsApproval} to approve`, icon: 'warning', tone: 'warning', tooltip: tip(summary) }
	}
	if (c.needsRepair > 0) {
		return { ...base, text: `Tailnet: ${c.needsRepair} to repair`, icon: 'warning', tone: 'warning', tooltip: tip(summary) }
	}
	if (c.errors > 0) {
		return { ...base, text: `Tailnet: ${c.errors} problem${c.errors === 1 ? '' : 's'}`, icon: 'warning', tone: 'warning', tooltip: tip(summary) }
	}
	if (c.paired > 0) {
		return { ...base, text: `Tailnet: ${c.paired} paired`, icon: 'link', tone: 'success', tooltip: tip(summary) }
	}
	return { ...base, text: 'Tailnet', icon: 'globe', tone: 'neutral', tooltip: tip(summary) }
}
