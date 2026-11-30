import { assert, test } from 'orca/testing'
import {
	approve,
	dropExpiredRequests,
	emptyState,
	forgetPairing,
	ignore,
	noteRequest,
	parseState,
	recordKnownAs,
	recordPairing,
	rememberAddresses,
	REQUEST_TTL_MS,
	stateKey,
	unignore
} from './state.ts'
import { fixtureStatus, node } from './test-helpers.ts'

const NOW = 1_795_000_000_000

test('approve and ignore exclude each other and clear a pending request', () => {
	let state = noteRequest(emptyState(), 'p1', 'host-b', NOW)
	assert.ok(state.requests.p1)
	state = approve(state, 'p1', 'host-b', NOW)
	assert.ok(state.approved.p1)
	assert.equal(state.requests.p1, undefined)
	state = ignore(state, 'p1', 'host-b', NOW)
	assert.ok(state.ignored.p1)
	assert.equal(state.approved.p1, undefined)
	state = unignore(state, 'p1')
	assert.deepEqual(state.ignored, {})
})

test('repeated requests do not change state within an hour', () => {
	const first = noteRequest(emptyState(), 'p1', 'host-b', NOW)
	assert.equal(noteRequest(first, 'p1', 'host-b', NOW + 60_000), first)
	const later = noteRequest(first, 'p1', 'host-b', NOW + 2 * 60 * 60 * 1000)
	assert.notEqual(later, first)
	assert.equal(later.requests.p1.firstAt, NOW)
	assert.deepEqual(dropExpiredRequests(later, NOW + REQUEST_TTL_MS * 2).requests, {})
	assert.equal(dropExpiredRequests(later, NOW), later)
})

test('pairing records and known names', () => {
	let state = recordKnownAs(emptyState(), 'p1', 'build box', NOW)
	assert.equal(recordKnownAs(state, 'p1', 'build box', NOW + 1), state)
	state = recordPairing(state, 'p1', 'env-1', 'host-b', NOW)
	assert.equal(state.pairings.p1.envId, 'env-1')
	assert.equal(state.knownAs.p1, undefined, 'a real pairing replaces a known name')
	assert.deepEqual(forgetPairing(state, 'p1').pairings, {})
})

test('remembers addresses and keeps the ones a peer gave up', () => {
	const status = fixtureStatus()
	const hostB = node(status, 'host-b')
	let state = rememberAddresses(emptyState(), [hostB])
	assert.deepEqual(state.addresses[hostB.id].ips, ['100.64.0.2', 'fd7a:115c:a1e0::2'])
	assert.equal(rememberAddresses(state, [hostB]), state, 'an unchanged tailnet changes nothing')
	const moved = { ...hostB, ips: ['100.64.0.20', 'fd7a:115c:a1e0::2'], dnsName: 'host-b2.tail0000.ts.net', name: 'host-b2' }
	state = rememberAddresses(state, [moved])
	assert.deepEqual(state.addresses[hostB.id].pastIps, ['100.64.0.2'])
	assert.deepEqual(state.addresses[hostB.id].pastDnsNames, ['host-b.tail0000.ts.net'])
	const back = rememberAddresses(state, [hostB])
	assert.deepEqual(back.addresses[hostB.id].pastIps, ['100.64.0.20'], 'a current address is never listed as past')
	assert.equal(rememberAddresses(back, [hostB], new Set([hostB.id])), back, 'nothing to prune, nothing changes')
	assert.deepEqual(rememberAddresses(back, [], new Set()).addresses, {}, 'machines that left the tailnet are forgotten')
})

test('parseState keeps what is valid and drops the rest', () => {
	assert.deepEqual(parseState(null), emptyState())
	assert.deepEqual(parseState({ version: 2 }), emptyState())
	const parsed = parseState({
		version: 1,
		approved: { p1: { name: 'host-b', at: NOW }, bad: { name: 3 } },
		pairings: { p1: { envId: 'e', envName: 'host-b', at: NOW } },
		addresses: { p1: { name: 'host-b', dnsName: null, ips: ['100.64.0.2'], pastIps: [], pastDnsNames: [] } }
	})
	assert.deepEqual(Object.keys(parsed.approved), ['p1'])
	assert.equal(parsed.pairings.p1.envId, 'e')
	assert.equal(stateKey(parsed), stateKey(parseState(JSON.parse(JSON.stringify(parsed)))))
})
