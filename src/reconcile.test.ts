import { assert, test } from 'orca/testing'
import { parseConfig } from './config.ts'
import type { EnvMatch } from './environments.ts'
import type { HelloResult } from './probe.ts'
import type { TailnetSnapshot } from './protocol.ts'
import {
	backoffMs,
	buildPeerViews,
	countPeers,
	newRuntime,
	pairCandidates,
	statusBarProps,
	type PeerRuntime,
	type ProbeInfo,
	type ReconcileInput
} from './reconcile.ts'
import { approve, emptyState, ignore, noteRequest, recordKnownAs, type PersistedState } from './state.ts'
import { fixtureStatus, node } from './test-helpers.ts'

const NOW = 1_795_000_000_000
const status = fixtureStatus()
const B = node(status, 'host-b')

const helloOk = (approvedYou = false, pairedWithYou: boolean | null = false): HelloResult => ({
	kind: 'ok',
	hello: { version: '0.0.1', runtimeId: 'runtime-b', approvedYou, pairedWithYou }
})

function probe(hello: HelloResult | null, orcaPortOpen: boolean | null = true): ProbeInfo {
	return { address: 'host-b.tail0000.ts.net', addressKind: 'magicdns', dialIp: '100.64.0.2', orcaPortOpen, latencyMs: 12, hello }
}

function input(parts: {
	state?: PersistedState
	probe?: ProbeInfo
	match?: EnvMatch
	rt?: PeerRuntime
	config?: Record<string, unknown>
}): ReconcileInput {
	return {
		now: NOW,
		config: parseConfig(parts.config ?? {}),
		status,
		state: parts.state ?? emptyState(),
		probes: new Map(parts.probe ? [[B.id, parts.probe]] : []),
		matches: new Map(parts.match ? [[B.id, parts.match]] : []),
		runtime: new Map(parts.rt ? [[B.id, parts.rt]] : [])
	}
}

function viewOfB(i: ReconcileInput) {
	const view = buildPeerViews(i).find((v) => v.id === B.id)
	if (!view) throw new Error('host-b missing')
	return view
}

const match = (
	addressState: EnvMatch['addressState'],
	host = 'host-b.tail0000.ts.net',
	via: EnvMatch['via'] = 'address'
): EnvMatch => ({
	env: { id: 'env-b', name: 'host-b', endpoint: `ws://${host}:6768`, runtimeId: null, managed: false },
	host,
	addressState,
	via,
	verified: via === 'record' || via === 'known' || via === 'address'
})

test('a found peer needs approval and offers Pair and Ignore', () => {
	const view = viewOfB(input({ probe: probe(helloOk()) }))
	assert.equal(view.status, 'needs-approval')
	assert.equal(view.canApprove, true)
	assert.equal(view.canPair, false, 'Pair approves; Retry is for approved peers')
	assert.equal(view.canIgnore, true)
	assert.equal(view.canRepair, false)
	assert.equal(view.orca, 'yes')
	assert.equal(view.pluginVersion, '0.0.1')
	const asked = viewOfB(input({ probe: probe(helloOk()), state: noteRequest(emptyState(), B.id, 'host-b', NOW) }))
	assert.match(asked.message, /asked to pair/)
	assert.equal(asked.requestedAt, NOW)
})

test('approved peers become pairing candidates; waiting peers are asked again only after a while', () => {
	const state = approve(emptyState(), B.id, 'host-b', NOW)
	const i = input({ probe: probe(helloOk()), state })
	assert.equal(viewOfB(i).status, 'pairing')
	assert.equal(viewOfB(i).canPair, false, 'no button while it is about to pair')
	assert.deepEqual(pairCandidates(buildPeerViews(i), i), [B.id])

	const waiting = { ...newRuntime(), waiting: true, lastRequestAt: NOW - 60_000 }
	const w = input({ probe: probe(helloOk(false)), state, rt: waiting })
	assert.equal(viewOfB(w).status, 'waiting-for-peer')
	assert.equal(viewOfB(w).canPair, true, 'offered as Retry')
	assert.deepEqual(pairCandidates(buildPeerViews(w), w), [])
	const approvedThere = input({ probe: probe(helloOk(true)), state, rt: waiting })
	assert.deepEqual(pairCandidates(buildPeerViews(approvedThere), approvedThere), [B.id])

	const backingOff = input({ probe: probe(helloOk()), state, rt: { ...newRuntime(), backoffUntil: NOW + 1000, lastError: 'x' } })
	assert.deepEqual(pairCandidates(buildPeerViews(backingOff), backingOff), [])
	assert.equal(viewOfB(backingOff).status, 'error')
})

test('a peer that asked to pair can be approved even when its pairing port does not answer here', () => {
	const asked = noteRequest(emptyState(), B.id, 'host-b', NOW)
	const i = input({ probe: probe({ kind: 'absent' }, false), state: asked })
	const view = viewOfB(i)
	assert.equal(view.status, 'needs-approval')
	assert.match(view.message, /does not answer from here/)
	assert.equal(view.canApprove, true)
	assert.deepEqual(pairCandidates(buildPeerViews(i), i), [], 'it cannot be asked for a link from here')
})

test('autoApprove counts as approval for trusted peers only', () => {
	const i = input({ probe: probe(helloOk()), config: { autoApprove: true } })
	assert.equal(viewOfB(i).approved, true)
	const d = buildPeerViews(input({ config: { autoApprove: true } })).find((v) => v.name === 'host-d')
	assert.equal(d?.approved, false)
	assert.equal(d?.status, 'untrusted')
})

test('saved environments: MagicDNS and IP are paired, an old address needs repair', () => {
	// host-b has saved this machine too.
	const both = helloOk(false, true)
	assert.equal(viewOfB(input({ probe: probe(both), match: match('magicdns') })).status, 'paired')
	const ip = viewOfB(input({ probe: probe(both), match: match('ip', '100.64.0.2') }))
	assert.equal(ip.status, 'paired')
	assert.equal(ip.canRepair, true, 'an IP pairing can be moved to the MagicDNS name')
	const stale = viewOfB(input({ probe: probe(helloOk()), match: match('stale', '100.64.0.99') }))
	assert.equal(stale.status, 'needs-repair')
	assert.equal(stale.canRepair, true)
	assert.equal(stale.canPair, false)
	const noPlugin = viewOfB(input({ probe: probe({ kind: 'absent' }), match: match('stale', '100.64.0.99') }))
	assert.equal(noPlugin.canRepair, false, 'repair needs the plugin on the peer')
	const known = viewOfB(input({ probe: probe(both), state: recordKnownAs(emptyState(), B.id, 'build box', NOW) }))
	assert.equal(known.status, 'paired')
	assert.equal(known.canPair, false)
})

test('a peer already saved here can still be approved to pair back (finding 7)', () => {
	const asked = noteRequest(emptyState(), B.id, 'host-b', NOW)
	const i = input({ probe: probe(helloOk()), match: match('magicdns'), state: asked })
	const view = viewOfB(i)
	assert.equal(view.status, 'needs-approval', 'the request for access shows, although host-b is saved here')
	assert.match(view.message, /Saved here as host-b/)
	assert.equal(view.canApprove, true)
	assert.equal(view.environment?.id, 'env-b')
	// Approving only grants access: it never saves host-b a second time.
	const approved = input({ probe: probe(helloOk()), match: match('magicdns'), state: approve(asked, B.id, 'host-b', NOW) })
	assert.equal(viewOfB(approved).status, 'paired')
	assert.deepEqual(pairCandidates(buildPeerViews(approved), approved), [])
	// Without a request, approving is still offered, in case host-b ever needs a new link.
	const quiet = viewOfB(input({ probe: probe(helloOk(false, true)), match: match('magicdns') }))
	assert.equal(quiet.status, 'paired')
	assert.equal(quiet.canApprove, true)
})

test('a peer saved here that has not saved this machine asks for approval here', () => {
	// Saved one way only (an earlier manual pairing, say): host-b reports it lacks this machine.
	const oneWay = viewOfB(input({ probe: probe(helloOk(false, false)), match: match('ip', '100.64.0.2') }))
	assert.equal(oneWay.status, 'needs-approval', 'not left as Paired with no button to press')
	assert.equal(
		oneWay.message,
		'Saved here as host-b, but host-b has not saved this machine. Press Pair to let host-b pair with this machine too.'
	)
	assert.equal(oneWay.canApprove, true)
	assert.equal(oneWay.environment?.id, 'env-b', 'the saved environment still shows')
	const counted = buildPeerViews(input({ probe: probe(helloOk(false, false)), match: match('magicdns') }))
	assert.equal(countPeers(counted).needsApproval, 1)

	// Once approved here, the rest is up to host-b, and the message says so.
	const approved = viewOfB(
		input({
			probe: probe(helloOk(false, false)),
			match: match('magicdns'),
			state: approve(emptyState(), B.id, 'host-b', NOW)
		})
	)
	assert.equal(approved.status, 'paired')
	assert.match(approved.message, /host-b has not saved this machine yet: press Pair for this machine in Tailnet Pair on host-b\.$/)
	assert.deepEqual(pairCandidates([approved], input({ match: match('magicdns') })), [], 'nothing to fetch: it is saved here')

	// Not when it is unknown whether host-b has this machine, nor when the saved entry needs repair.
	assert.equal(viewOfB(input({ probe: probe(helloOk(false, null)), match: match('magicdns') })).status, 'paired')
	assert.equal(viewOfB(input({ probe: probe(helloOk(false, false)), match: match('stale', '100.64.0.99') })).status, 'needs-repair')
	// Nor once host-b has it.
	assert.equal(viewOfB(input({ probe: probe(helloOk(false, true)), match: match('magicdns') })).status, 'paired')
})

test('phones and TVs are left out unless Include phones and TVs is on', () => {
	const listed = (config: Record<string, unknown>) => buildPeerViews(input({ config })).map((v) => v.name)
	const mobile = ['phone-a', 'tablet-a', 'tv-a']
	assert.deepEqual(
		listed({}).filter((name) => mobile.includes(name)),
		[],
		'iOS, Android and tvOS devices are not listed by default'
	)
	assert.deepEqual(listed({ includeMobileNodes: true }).filter((name) => mobile.includes(name)).sort(), mobile)
	// Everything else is listed either way.
	assert.deepEqual(listed({}), listed({ includeMobileNodes: true }).filter((name) => !mobile.includes(name)))
})

test('unverified guesses never allow Repair and never hold pairing back (finding 4)', () => {
	for (const via of ['runtime', 'history', 'name'] as const) {
		const guess = match('stale', '100.64.0.99', via)
		const view = viewOfB(input({ probe: probe(helloOk()), match: guess }))
		assert.equal(view.canRepair, false, `${via}: no Repair on a guess`)
		assert.equal(view.environment?.verified, false)
		assert.match(view.message, /pairing checks that with Orca/)
		const approved = input({ probe: probe(helloOk()), match: guess, state: approve(emptyState(), B.id, 'host-b', NOW) })
		assert.deepEqual(pairCandidates(buildPeerViews(approved), approved), [B.id], `${via}: pairing goes ahead and lets Orca decide`)
	}
	// A tunnel the peer's own runtime id points at: shown as a probable pairing, and left alone.
	const tunnel = viewOfB(input({ probe: probe(helloOk(false, true)), match: match('other', '127.0.0.1', 'runtime') }))
	assert.equal(tunnel.status, 'paired')
	assert.match(tunnel.message, /not verified/)
	assert.equal(tunnel.canRepair, false)
	const approvedTunnel = input({
		probe: probe(helloOk()),
		match: match('other', '127.0.0.1', 'runtime'),
		state: approve(emptyState(), B.id, 'host-b', NOW)
	})
	assert.deepEqual(pairCandidates(buildPeerViews(approvedTunnel), approvedTunnel), [])
	// Verified matches keep Repair.
	assert.equal(viewOfB(input({ probe: probe(helloOk()), match: match('stale', '100.64.0.99', 'record') })).canRepair, true)
	assert.equal(viewOfB(input({ probe: probe(helloOk()), match: match('stale', '100.64.0.99', 'known') })).canRepair, true)
})

test('the plugin missing, a refusal and an old protocol read differently', () => {
	assert.equal(viewOfB(input({ probe: probe({ kind: 'absent' }, true) })).status, 'orca-only')
	assert.equal(viewOfB(input({ probe: probe({ kind: 'absent' }, false) })).status, 'no-orca')
	assert.equal(viewOfB(input({ probe: probe({ kind: 'absent' }, false) })).orca, 'no')
	const refused = viewOfB(input({ probe: probe({ kind: 'refused' }) }))
	assert.equal(refused.status, 'error')
	assert.equal(refused.pluginRefusesUs, true)
	assert.equal(viewOfB(input({ probe: probe({ kind: 'incompatible', version: '9.0.0' }) })).status, 'error')
	assert.equal(viewOfB(input({})).status, 'no-orca')
	assert.equal(viewOfB(input({})).message, 'Not probed yet.')
})

test('a peer that turned the hello away under load reads as busy; what it said before still stands', () => {
	const busy = viewOfB(input({ probe: probe({ kind: 'busy', retryAfterMs: 2000 }) }))
	assert.equal(busy.status, 'busy')
	assert.equal(busy.orca, 'yes')
	assert.equal(busy.pluginBusy, true)
	assert.equal(busy.pluginVersion, null)
	assert.match(busy.message, /too busy to answer/)
	assert.equal(viewOfB(input({ probe: probe({ kind: 'busy', retryAfterMs: null }, false) })).orca, 'yes')

	// The worker keeps the last answer and marks the probe busy.
	const kept = viewOfB(input({ probe: { ...probe(helloOk()), busy: true } }))
	assert.equal(kept.status, 'needs-approval')
	assert.equal(kept.pluginVersion, '0.0.1')
	assert.equal(kept.pluginBusy, true)
	assert.equal(kept.canApprove, true)

	// A busy peer that asked to pair is told apart from one whose port does not answer.
	const asked = viewOfB(
		input({ probe: probe({ kind: 'busy', retryAfterMs: 2000 }), state: noteRequest(emptyState(), B.id, 'host-b', NOW) })
	)
	assert.equal(asked.status, 'needs-approval')
	assert.ok(!/does not answer/.test(asked.message), asked.message)
})

test('ignored, untrusted and offline peers offer no pairing', () => {
	const ignored = viewOfB(input({ probe: probe(helloOk()), state: ignore(emptyState(), B.id, 'host-b', NOW) }))
	assert.equal(ignored.status, 'ignored')
	assert.equal(ignored.canPair, false)
	assert.equal(ignored.canApprove, false)
	assert.equal(ignored.canIgnore, false)
	const views = buildPeerViews(input({}))
	assert.equal(views.find((v) => v.name === 'host-e')?.status, 'untrusted')
	const f = views.find((v) => v.name === 'host-f')
	assert.equal(f?.status, 'offline')
	assert.equal(f?.lastSeen, Date.parse('2026-11-29T20:00:00Z'))
	assert.equal(views[views.length - 1].status, 'offline', 'offline peers sort last')
})

test('counts and the status bar', () => {
	const i = input({ probe: probe(helloOk()) })
	const counts = countPeers(buildPeerViews(i))
	assert.equal(counts.needsApproval, 1)
	const snapshot = {
		enabled: true,
		tailscale: { state: 'running', message: '', selfName: 'host-a', selfDnsName: null, magicDns: true },
		orcaCli: { ok: true, message: '' },
		counts
	} as unknown as TailnetSnapshot
	const bar = statusBarProps(snapshot)
	assert.equal(bar.text, 'Tailnet: 1 to approve')
	assert.equal(bar.tone, 'warning')
	assert.equal(statusBarProps({ ...snapshot, enabled: false }).text, 'Tailnet: off')
	assert.equal(
		statusBarProps({ ...snapshot, tailscale: { ...snapshot.tailscale, state: 'stopped' } }).text,
		'Tailnet: offline'
	)
	assert.equal(
		statusBarProps({ ...snapshot, counts: { ...counts, needsApproval: 0, paired: 2 } }).text,
		'Tailnet: 2 paired'
	)
	assert.equal(backoffMs(1), 30_000)
	assert.equal(backoffMs(2), 60_000)
	assert.equal(backoffMs(20), 30 * 60 * 1000)
})
