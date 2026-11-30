import { assert, test } from 'orca/testing'
import { parseConfig, parseSelectors } from './config.ts'
import { decideTrust, selectorMatch } from './trust.ts'
import { fixtureStatus, node } from './test-helpers.ts'
import type { TailnetNode } from './tailscale.ts'

const status = fixtureStatus()
const self = status.self

test('by default trusts only untagged machines of the same user, never foreign ones', () => {
	const rules = parseConfig({})
	assert.deepEqual(decideTrust(node(status, 'host-b'), self, rules), {
		trusted: true,
		reason: 'owned by your Tailscale user'
	})
	assert.equal(decideTrust(node(status, 'host-c'), self, rules).trusted, false)
	assert.equal(decideTrust(node(status, 'host-d'), self, rules).reason, 'owned by another Tailscale user')
	assert.equal(decideTrust(node(status, 'host-e'), self, rules).reason, 'shared in from another tailnet')
	assert.equal(decideTrust(node(status, 'host-g'), self, rules).reason, 'a machine of someone this tailnet shares with')
	assert.equal(decideTrust(node(status, 'us-test-wg-001'), self, rules).reason, 'Mullvad exit node')
	assert.equal(decideTrust(node(status, 'host-a'), self, rules).reason, 'this machine')
})

test('allowed tags trust tagged machines', () => {
	const rules = parseConfig({ allowedTags: 'orca' })
	assert.deepEqual(decideTrust(node(status, 'host-c'), self, rules), { trusted: true, reason: 'tagged tag:orca' })
	assert.equal(decideTrust(node(status, 'host-d'), self, rules).trusted, false)
})

test('Allowed peers: typed selectors, case kept for node ids', () => {
	assert.deepEqual(parseSelectors('host-b, Host-D.tail0000.TS.net., nB000000002CNTRL, id:custom-ID, host-b'), [
		{ kind: 'label', value: 'host-b' },
		{ kind: 'fqdn', value: 'host-d.tail0000.ts.net' },
		{ kind: 'id', value: 'nB000000002CNTRL' },
		{ kind: 'id', value: 'custom-ID' }
	])
	assert.deepEqual(parseSelectors(undefined), [])
})

test('a node id vouches for a machine whoever owns it; a name only narrows (finding 1)', () => {
	const byId = parseConfig({ allowedPeers: 'nD000000004CNTRL' })
	assert.equal(decideTrust(node(status, 'host-d'), self, byId).trusted, true, 'listed by id: trusted although another user owns it')
	assert.equal(decideTrust(node(status, 'host-b'), self, byId).reason, 'not in Allowed peers')

	const byName = parseConfig({ allowedPeers: 'host-d.tail0000.ts.net, host-b' })
	assert.equal(decideTrust(node(status, 'host-d'), self, byName).trusted, false, 'a name does not override ownership')
	assert.equal(decideTrust(node(status, 'host-b'), self, byName).trusted, true)
	assert.equal(decideTrust(node(status, 'host-c'), self, byName).reason, 'not in Allowed peers')
})

test('an impostor that reports a listed host name is never matched (finding 1)', () => {
	// Another user's machine calls itself host-b; the control plane named it host-b-1.
	const impostor: TailnetNode = {
		...node(status, 'host-d'),
		id: 'nX000000099CNTRL',
		hostName: 'host-b',
		dnsName: 'host-b-1.tail0000.ts.net',
		name: 'host-b-1',
		userId: 1002
	}
	const rules = parseConfig({ allowedPeers: 'host-b', autoApprove: true, requireSameUser: false })
	assert.equal(selectorMatch(impostor, rules.allowedPeers), null, 'its self-reported host name is never used')
	assert.equal(decideTrust(impostor, self, rules).reason, 'not in Allowed peers')
	// A host name that looks like a listed node id does not match that id either.
	const lookalike: TailnetNode = { ...impostor, hostName: 'nB000000002CNTRL', dnsName: 'nb000000002cntrl.tail0000.ts.net' }
	assert.equal(selectorMatch(lookalike, parseSelectors('nB000000002CNTRL')), null)
})

test('a bare label only matches machines of this tailnet', () => {
	const foreignNamesake: TailnetNode = { ...node(status, 'host-e'), dnsName: 'host-b.other0000.ts.net', name: 'host-b' }
	assert.equal(selectorMatch(foreignNamesake, parseSelectors('host-b')), null)
	assert.equal(selectorMatch(foreignNamesake, parseSelectors('host-b.other0000.ts.net')), 'name')
})

test('foreign machines need the explicit setting, even when listed by id (finding 2)', () => {
	const open = parseConfig({ requireSameUser: false })
	assert.equal(decideTrust(node(status, 'host-e'), self, open).trusted, false, 'shared-in without ShareeNode')
	assert.equal(decideTrust(node(status, 'host-g'), self, open).trusted, false, 'sharee')
	assert.equal(decideTrust(node(status, 'host-d'), self, open).trusted, true, 'a member of this tailnet')
	assert.equal(decideTrust(node(status, 'host-e'), self, parseConfig({ allowedPeers: 'nE000000005CNTRL' })).trusted, false)
	assert.equal(
		decideTrust(node(status, 'host-e'), self, parseConfig({ allowedPeers: 'nE000000005CNTRL', allowSharedNodes: true })).trusted,
		true
	)
	const unknown: TailnetNode = { ...node(status, 'host-b'), membership: 'unknown' }
	assert.equal(decideTrust(unknown, self, open).reason, 'not shown to be a member of this tailnet')
})

test('a tagged machine does not count as the same user as other tagged machines', () => {
	const taggedSelf = { ...node(status, 'host-c'), id: 'nSELFTAGGED' }
	const otherTagged = { ...node(status, 'host-c'), id: 'nOTHER', tags: ['tag:server'] }
	assert.equal(decideTrust(otherTagged, taggedSelf, parseConfig({})).trusted, false)
})
