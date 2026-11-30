import { assert, test } from 'orca/testing'
import { addressStateFor, keyVerified, matchEnvironments, uniqueEnvironmentName, type MatchContext } from './environments.ts'
import type { OrcaEnvironment } from './orca-cli.ts'
import { emptyState, recordPairing, rememberAddresses } from './state.ts'
import { fixtureEnvironments, fixtureStatus, node } from './test-helpers.ts'

const status = fixtureStatus()
const hostB = node(status, 'host-b')

function env(id: string, name: string, endpoint: string, extra: Partial<OrcaEnvironment> = {}): OrcaEnvironment {
	return { id, name, endpoint, runtimeId: null, managed: false, ...extra }
}

function context(extra: Partial<MatchContext> = {}): MatchContext {
	return { self: status.self, peers: status.peers, addresses: {}, pairings: {}, runtimeIds: {}, ...extra }
}

test('classifies an endpoint against a peer', () => {
	assert.equal(addressStateFor('host-b.tail0000.ts.net', hostB), 'magicdns')
	assert.equal(addressStateFor('host-b', hostB), 'magicdns')
	assert.equal(addressStateFor('100.64.0.2', hostB), 'ip')
	assert.equal(addressStateFor('100.64.0.99', hostB), 'stale')
	assert.equal(addressStateFor('old-b.tail0000.ts.net', hostB), 'stale')
	assert.equal(addressStateFor('127.0.0.1', hostB), 'other')
})

test('matches by MagicDNS name and by current IP', () => {
	const matches = matchEnvironments(
		[env('e1', 'B', 'ws://host-b.tail0000.ts.net:6768'), env('e2', 'D', 'ws://100.64.0.4:6768')],
		context()
	)
	assert.equal(matches.get(hostB.id)?.addressState, 'magicdns')
	assert.equal(matches.get(node(status, 'host-d').id)?.addressState, 'ip')
})

test('an old IP of a known peer is stale (from address history)', () => {
	const old = { ...hostB, ips: ['100.64.0.50'] }
	const addresses = rememberAddresses(rememberAddresses(emptyState(), [old]), [hostB]).addresses
	const matches = matchEnvironments([env('e1', 'work laptop', 'ws://100.64.0.50:6768')], context({ addresses }))
	const match = matches.get(hostB.id)
	assert.equal(match?.addressState, 'stale')
	assert.equal(match?.via, 'history')
})

test('an unknown Tailscale IP is tied to a peer by environment name, only when unambiguous', () => {
	const environments = fixtureEnvironments()
	const matches = matchEnvironments(environments, context())
	const match = matches.get(hostB.id)
	assert.equal(match?.env.name, 'host-b')
	assert.equal(match?.addressState, 'stale')
	assert.equal(match?.via, 'name')
	// The SSH-managed environment points at host-c's IP but is never touched.
	assert.equal(matches.get(node(status, 'host-c').id), undefined)
	// The loopback tunnel matches nothing by address or name.
	assert.equal([...matches.values()].some((m) => m.env.name === 'build box'), false)
})

test('a name Orca reported for the peer ties that environment to it, whatever its address', () => {
	const knownAs = { [hostB.id]: { envName: 'Work Laptop', at: 1 } }
	const stale = env('e7', 'work laptop', 'ws://100.64.0.250:6768')
	const viaKnown = matchEnvironments([stale], context({ knownAs })).get(hostB.id)
	assert.equal(viaKnown?.via, 'known')
	assert.equal(viaKnown?.addressState, 'stale', 'a re-added machine: same server, old address')
	const tunnel = env('e8', 'Work Laptop', 'ws://127.0.0.1:16768')
	assert.equal(matchEnvironments([tunnel], context({ knownAs })).get(hostB.id)?.addressState, 'other')
})

test('the runtime id a peer reports ties a tunnel environment to it, unverified', () => {
	const tunnel = env('e9', 'build box', 'ws://127.0.0.1:16768', { runtimeId: 'runtime-d' })
	const matches = matchEnvironments([tunnel], context({ runtimeIds: { [node(status, 'host-d').id]: 'runtime-d' } }))
	const match = matches.get(node(status, 'host-d').id)
	assert.equal(match?.addressState, 'other')
	assert.equal(match?.via, 'runtime')
	assert.equal(match?.verified, false)
	assert.equal(keyVerified(match ?? { via: 'runtime' }), false)
})

test('a runtime id a peer claims never takes another server\'s environment (finding 4)', () => {
	const hostD = node(status, 'host-d')
	// host-d's own environment, dialing host-d's current MagicDNS name, last seen running runtime-d.
	const dEnv = env('e-d', 'host-d', 'ws://host-d.tail0000.ts.net:6768', { runtimeId: 'runtime-d' })
	// host-b reports host-d's runtime id about itself.
	const matches = matchEnvironments([dEnv], context({ runtimeIds: { [hostB.id]: 'runtime-d' } }))
	assert.equal(matches.get(hostB.id), undefined, 'not attributed to the peer that claims it')
	assert.equal(matches.get(hostD.id)?.via, 'address')
	assert.equal(matches.get(hostD.id)?.addressState, 'magicdns')
	assert.equal(matches.get(hostD.id)?.verified, true)
})

test('verified matches win over guesses for the same peer', () => {
	const guess = env('e1', 'host-b', 'ws://100.64.0.250:6768')
	const real = env('e2', 'other name', 'ws://100.64.0.2:6768')
	const best = matchEnvironments([guess, real], context()).get(hostB.id)
	assert.equal(best?.env.id, 'e2')
	assert.equal(best?.verified, true)
})

test('a pairing record wins, and the best environment per peer is kept', () => {
	const pairings = recordPairing(emptyState(), hostB.id, 'e1', 'host-b', 1).pairings
	const matches = matchEnvironments(
		[env('e1', 'host-b', 'ws://100.64.0.77:6768'), env('e2', 'B by name', 'ws://host-b.tail0000.ts.net:6768')],
		context({ pairings })
	)
	assert.equal(matches.get(hostB.id)?.env.id, 'e2', 'a working MagicDNS environment beats a stale record')
	const onlyRecord = matchEnvironments([env('e1', 'renamed', 'ws://100.64.0.4:6768')], context({ pairings }))
	assert.equal(onlyRecord.get(hostB.id)?.addressState, 'stale', 'a recorded environment now pointing at another peer is stale')
	assert.equal(onlyRecord.get(node(status, 'host-d').id), undefined)
})

test('never matches this machine or managed environments', () => {
	const matches = matchEnvironments(
		[env('e1', 'self', 'ws://100.64.0.1:6768'), env('e2', 'host-b', 'ws://100.64.0.2:6768', { managed: true })],
		context()
	)
	assert.equal(matches.size, 0)
})

test('picks an unused environment name', () => {
	const existing = [env('a', 'host-b', 'ws://x:1'), env('b', 'Host-B-2', 'ws://x:1')]
	assert.equal(uniqueEnvironmentName('host-c', existing), 'host-c')
	assert.equal(uniqueEnvironmentName('host-b', existing), 'host-b-3')
	assert.equal(uniqueEnvironmentName('local', []), 'local-peer')
	assert.equal(uniqueEnvironmentName('   ', []), 'tailnet-peer')
})
