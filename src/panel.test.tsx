import { assert, mockHost, mount, test } from 'orca/testing'
import * as panel from './panel.tsx'
import { PEERS, SAMPLE, snapshotWith, TAILSCALE_FAILED } from './panel-fixtures.ts'
import type { PeerView, TailnetSnapshot } from './protocol.ts'

function hostWith(state: TailnetSnapshot, record: { name: string; input: unknown }[] = []) {
	let current = state
	const update = (fn: (s: TailnetSnapshot) => TailnetSnapshot) => (input: unknown, name: string) => {
		record.push({ name, input })
		current = fn(current)
		return current
	}
	return mockHost({
		requests: {
			'tailnet.state': () => current,
			'tailnet.scan': () => {
				record.push({ name: 'tailnet.scan', input: undefined })
				return { ...current, scanning: true }
			},
			'tailnet.approve': (input) =>
				update((s) => ({
					...s,
					peers: s.peers.map((p) => (p.id === input.peerId ? { ...p, status: 'pairing', approved: true, canPair: false } : p))
				}))(input, 'tailnet.approve'),
			'tailnet.ignore': (input) =>
				update((s) => ({
					...s,
					peers: s.peers.map((p) => (p.id === input.peerId ? { ...p, status: 'ignored', ignored: true, canPair: false } : p))
				}))(input, 'tailnet.ignore'),
			'tailnet.unignore': (input) => update((s) => s)(input, 'tailnet.unignore'),
			'tailnet.repair': (input) =>
				update((s) => ({
					...s,
					peers: s.peers.map((p) => (p.id === input.peerId ? { ...p, status: 'pairing', canRepair: false } : p))
				}))(input, 'tailnet.repair')
		}
	})
}

test('lists peers with Orca, pairing state, last seen and latency', async () => {
	const view = await mount(panel, { host: hostWith(SAMPLE) })
	try {
		assert.ok(view.find({ text: 'Tailnet Pair' }))
		assert.deepEqual(view.rowsOf({ label: 'Tailnet peers' }), PEERS.map((p) => p.id))
		assert.ok(view.find({ label: 'host-b: Needs approval' }))
		assert.ok(view.find({ label: 'host-c: Needs repair' }))
		assert.ok(view.find({ text: '1 paired' }))
		assert.deepEqual(view.errors, [])
		assert.deepEqual(view.warnings, [])
		assert.deepEqual(view.refusals, [])
	} finally {
		await view.unmount()
	}
})

test('Pair approves the peer', async () => {
	const calls: { name: string; input: unknown }[] = []
	const view = await mount(panel, { host: hostWith(SAMPLE, calls) })
	try {
		await view.press({ role: 'button', text: 'Pair' })
		assert.deepEqual(calls, [{ name: 'tailnet.approve', input: { peerId: 'nB000000002CNTRL' } }])
		assert.equal(view.find({ label: 'host-b: Needs approval' }), null)
	} finally {
		await view.unmount()
	}
})

test('Repair asks for confirmation, warns about the new id, and can be cancelled', async () => {
	const calls: { name: string; input: unknown }[] = []
	const view = await mount(panel, { host: hostWith(SAMPLE, calls) })
	try {
		await view.press({ role: 'button', text: 'Repair…' })
		assert.ok(view.find({ label: 'Repair host-c?' }))
		assert.ok(view.find({ text: /new id/ }))
		assert.ok(view.find({ text: /Settings → Remote Orca Servers/ }))
		assert.deepEqual(calls, [], 'nothing happens before confirming')

		await view.press({ role: 'button', text: 'Cancel' })
		assert.equal(view.find({ label: 'Repair host-c?' }), null)

		await view.press({ role: 'button', text: 'Repair…' })
		await view.press({ role: 'button', text: 'Confirm repair' })
		assert.deepEqual(calls, [
			{
				name: 'tailnet.repair',
				input: { peerId: 'nC000000003CNTRL', envId: 'env-c', endpoint: 'ws://100.64.0.98:6768', confirm: true }
			}
		], 'the repair names the exact environment on screen')
	} finally {
		await view.unmount()
	}
})

test('Ignore, details for a selected peer, and Scan now', async () => {
	const calls: { name: string; input: unknown }[] = []
	const view = await mount(panel, { host: hostWith(SAMPLE, calls) })
	try {
		await view.selectRows({ label: 'Tailnet peers' }, ['nD000000004CNTRL'])
		assert.ok(view.find({ label: 'host-d' }))
		assert.ok(view.find({ text: /ws:\/\/host-d\.tail0000\.ts\.net:6768/ }))

		await view.press({ role: 'button', text: 'Scan now' })
		assert.ok(view.find({ role: 'button', text: 'Scanning…' }))

		const ignoreButtons = view.findAll({ role: 'button', text: 'Ignore' })
		await view.press(ignoreButtons[0])
		assert.equal(calls.filter((c) => c.name === 'tailnet.ignore').length, 1)
	} finally {
		await view.unmount()
	}
})

test('a repair that stopped stays under the peers that need you, with its reason; a busy peer reads as busy', async () => {
	const stopped: PeerView = {
		...PEERS[2],
		id: 'nG000000007CNTRL',
		name: 'host-g',
		ips: ['100.64.0.7'],
		message: 'Saved as host-g by IP 100.64.0.7; it breaks if that IP changes.',
		environment: {
			id: 'env-g',
			name: 'host-g',
			endpoint: 'ws://100.64.0.7:6768',
			host: '100.64.0.7',
			addressState: 'ip',
			verified: true
		},
		canRepair: true,
		lastError: 'Nothing was removed: host-g was too busy to make an access link. Press Repair to try again.'
	}
	const busyPeer: PeerView = {
		...PEERS[0],
		id: 'nH000000008CNTRL',
		name: 'host-h',
		ips: ['100.64.0.8'],
		status: 'busy',
		message: 'Tailnet Pair on host-h was too busy to answer this time. It is asked again on the next scan.',
		pluginVersion: null,
		pluginBusy: true,
		requestedAt: null,
		canApprove: false
	}
	const view = await mount(panel, { host: hostWith(snapshotWith([stopped, busyPeer])) })
	try {
		assert.ok(view.find({ label: 'host-g: Paired' }), 'listed although it is paired by IP')
		assert.ok(view.find({ text: /Nothing was removed: host-g was too busy/ }))
		assert.ok(view.find({ role: 'button', text: 'Repair…' }))
		assert.equal(view.find({ label: 'host-h: Busy' }), null, 'a busy peer needs nothing from you')

		await view.selectRows({ label: 'Tailnet peers' }, ['nH000000008CNTRL'])
		assert.ok(view.find({ label: 'host-h' }))
		assert.ok(view.find({ text: /too busy to answer; asked again on the next scan/ }))
		assert.equal(view.find({ text: /Plugin missing/ }), null)
		assert.deepEqual(view.errors, [])
		assert.deepEqual(view.warnings, [])
	} finally {
		await view.unmount()
	}
})

test('a failed Tailscale CLI shows the command, how it ended and what it printed', async () => {
	const silent = TAILSCALE_FAILED.diagnostics
	assert.ok(silent)
	assert.deepEqual(panel.diagnosticItems(silent), [
		{ label: 'Command', value: '/Applications/Tailscale.app/Contents/MacOS/Tailscale status --json', code: true },
		{ label: 'Result', value: 'exit code 0' },
		{ label: 'Output', value: 'none' }
	])
	assert.deepEqual(
		panel.diagnosticItems({ ...silent, exitCode: null, signal: 'SIGTERM', error: 'timed out', stderr: 'slow', stdout: '{"a":' }),
		[
			{ label: 'Command', value: '/Applications/Tailscale.app/Contents/MacOS/Tailscale status --json', code: true },
			{ label: 'Result', value: 'ended by SIGTERM, timed out' },
			{ label: 'Error output', value: 'slow', code: true },
			{ label: 'Output', value: '{"a":', code: true }
		]
	)

	const view = await mount(panel, { host: hostWith(snapshotWith([], { tailscale: TAILSCALE_FAILED })) })
	try {
		assert.ok(view.find({ label: 'Tailscale is not available' }))
		assert.ok(view.find({ text: /it printed nothing/ }))
		assert.ok(view.find({ text: /Contents\/MacOS\/Tailscale status --json/ }))
		assert.ok(view.find({ text: /exit code 0/ }))
		assert.deepEqual(view.errors, [])
		assert.deepEqual(view.warnings, [])
	} finally {
		await view.unmount()
	}
})

test('worker posts replace the state', async () => {
	const view = await mount(panel, { host: hostWith(SAMPLE) })
	try {
		await view.post('tailnet.changed', snapshotWith([]))
		assert.ok(view.find({ label: 'No tailnet peers yet' }))
	} finally {
		await view.unmount()
	}
})

test('explains when Tailscale or the orca CLI is unavailable, or pairing is off', async () => {
	const stopped = snapshotWith([], {
		tailscale: {
			state: 'stopped',
			message: 'Tailscale is stopped on this machine.',
			selfName: null,
			selfDnsName: null,
			magicDns: false,
			cli: '/usr/local/bin/tailscale',
			diagnostics: null
		}
	})
	let view = await mount(panel, { host: hostWith(stopped) })
	assert.ok(view.find({ label: 'Tailscale is not connected' }))
	await view.unmount()

	view = await mount(panel, { host: hostWith(snapshotWith([], { orcaCli: { ok: false, message: 'The orca command was not found.' } })) })
	assert.ok(view.find({ label: 'The orca command failed' }))
	await view.unmount()

	view = await mount(panel, { host: hostWith(snapshotWith([], { enabled: false })) })
	assert.ok(view.find({ label: 'Turned off' }))
	assert.equal(view.find({ role: 'button', text: 'Scan now' })?.disabled, true)
	await view.unmount()

	view = await mount(panel, {
		host: hostWith(snapshotWith([], { beacon: { listening: false, port: 6767, addresses: [], message: 'port 6767 is already in use on 100.64.0.1' } }))
	})
	assert.ok(view.find({ label: 'Peers cannot reach this machine' }))
	await view.unmount()
})
