// `orca plugin check` renders the panel once per scenario. The worker is mounted too, but stays
// inert under check (ORCA_PLUGIN_TEST_ROOT), so these scenarios stub its answers.
import { defineCheck } from 'orca/testing'
import { PEERS, SAMPLE, snapshotWith } from './panel-fixtures.ts'

export default defineCheck({
	inert: {},
	peers: { requests: { 'tailnet.state': SAMPLE } },
	allPaired: {
		requests: {
			'tailnet.state': snapshotWith(PEERS.filter((p) => p.status === 'paired' || p.status === 'offline'))
		}
	},
	empty: { requests: { 'tailnet.state': snapshotWith([]) } },
	tailscaleStopped: {
		requests: {
			'tailnet.state': snapshotWith([], {
				tailscale: {
					state: 'stopped',
					message: 'Tailscale is stopped on this machine.',
					selfName: null,
					selfDnsName: null,
					magicDns: false
				},
				beacon: { listening: false, port: 6767, addresses: [], message: 'Tailscale is not connected.' }
			})
		}
	},
	turnedOff: { requests: { 'tailnet.state': snapshotWith([], { enabled: false }) } }
})
