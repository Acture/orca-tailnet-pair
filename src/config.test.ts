import { assert, test } from 'orca/testing'
import { DEFAULT_CONFIG, describeTrust, parseConfig, parseList, parseTags } from './config.ts'

test('defaults are safe: no auto-approve, same user only, no shared nodes', () => {
	const config = parseConfig({})
	assert.deepEqual(config, DEFAULT_CONFIG)
	assert.equal(config.autoApprove, false)
	assert.equal(config.requireSameUser, true)
	assert.equal(config.allowSharedNodes, false)
	assert.equal(config.orcaPort, 6768)
})

test('clamps numbers and ignores values of the wrong type', () => {
	const config = parseConfig({
		orcaPort: 70000,
		beaconPort: 80,
		scanIntervalSeconds: 1,
		probeTimeoutMs: 99999,
		autoApprove: 'yes',
		enabled: false
	})
	assert.equal(config.orcaPort, 65535)
	assert.equal(config.beaconPort, 1024)
	assert.equal(config.scanIntervalSeconds, 15)
	assert.equal(config.probeTimeoutMs, 10000)
	assert.equal(config.autoApprove, false)
	assert.equal(config.enabled, false)
})

test('parses lists and tags', () => {
	assert.deepEqual(parseList(' Host-A, host-b\nhost-a ;nC0000CNTRL '), ['host-a', 'host-b', 'nc0000cntrl'])
	assert.deepEqual(parseTags('orca, tag:Build, orca'), ['tag:orca', 'tag:build'])
	assert.deepEqual(parseList(undefined), [])
})

test('describes who is trusted', () => {
	assert.equal(describeTrust(parseConfig({})), 'Trusts machines of your Tailscale user.')
	assert.equal(
		describeTrust(parseConfig({ allowedTags: 'orca' })),
		'Trusts machines of your Tailscale user or tagged tag:orca.'
	)
	assert.equal(
		describeTrust(parseConfig({ requireSameUser: false, allowedPeers: 'host-b', allowSharedNodes: true })),
		'Trusts only host-b; any machine in this tailnet; machines from other tailnets included.'
	)
})
