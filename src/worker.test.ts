// The worker end to end over Orca's mock host, with Tailscale, the Orca CLI and the network faked.
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import { settings, type JsonValue } from 'orca'
import { assert, mockHost, mount, mountWorker, test, type MockHost, type TestWorker } from 'orca/testing'
import { createBeaconHandler, MINT_MIN_INTERVAL_MS, type BeaconCaller, type BeaconListener } from './beacon.ts'
import type { CommandRunner } from './exec.ts'
import { OrcaCliError } from './orca-cli.ts'
import { httpJson, requestLink as realRequestLink, type HelloResult, type LinkResult } from './probe.ts'
import { BEACON_PROTOCOL, type TailnetSnapshot } from './protocol.ts'
import { STATE_KEY, type PersistedState } from './state.ts'
import type { TailnetNode, TailnetStatus } from './tailscale.ts'
import {
	FAKE_TOKEN,
	fakeLink,
	fixture,
	fakeOrca,
	fakeTailscale,
	fixtureStatus,
	gate,
	node,
	settle,
	until,
	type FakeOrca,
	type FakeTailscale
} from './test-helpers.ts'
import * as main from './worker.ts'
import { createWorkerActivator, deactivate, type WorkerDeps } from './worker.ts'

const status = fixtureStatus()
const B = node(status, 'host-b')

type BeaconHandler = (req: IncomingMessage, res: ServerResponse) => void

const helloOk = (approvedYou = true, pairedWithYou: boolean | null = false): HelloResult => ({
	kind: 'ok',
	hello: { version: '0.0.1', runtimeId: 'runtime-b', approvedYou, pairedWithYou }
})

type Harness = {
	worker: TestWorker
	host: MockHost
	ts: FakeTailscale
	cli: FakeOrca
	calls: { hello: string[]; tcp: string[]; link: { ip: string; port: number; address: string }[] }
	settled: TailnetSnapshot[]
	waitFor: (count: number) => Promise<TailnetSnapshot>
	clock: { now: number }
	/** Every wait the worker asked for before asking a busy or rate-limiting peer again. */
	delays: number[]
	/** Each Tailscale client the worker made: the binary and the environment it would run it with. */
	tailscaleClients: { binary: string; env: NodeJS.ProcessEnv }[]
	/** Ports of the real listeners, in bind order (realBeacon only). */
	beaconPort: () => number
	/**
	 * Every startBeacon call (one address each), how many listeners are open now, and the
	 * worker's beacon handler, for requests from chosen Tailscale addresses.
	 */
	beacon: { starts: string[]; open: () => number; handler: () => BeaconHandler }
	/** Change a setting the way Settings does: Orca tells the worker it changed. */
	setSetting: (key: string, value: JsonValue) => Promise<void>
}

type Options = {
	/** What `tailscale status` gives, or the error it throws. */
	status?: TailnetStatus | Error
	cli?: FakeOrca
	hello?: (ip: string) => HelloResult
	link?: (ip: string, address: string) => LinkResult | Promise<LinkResult>
	settings?: Record<string, string | number | boolean>
	storage?: Record<string, JsonValue>
	realBeacon?: boolean
	/** Addresses whose next N binds fail as if the port were taken. */
	failBind?: Map<string, number>
	/** While set, every bind waits on it. */
	bindGate?: { promise: Promise<void> | null }
	cleanupWaitMs?: number
	/** Run the interval timer this fast instead of driving scans by hand. */
	intervalMs?: number
	/** A clock shared with something else in the test, such as a peer's beacon. */
	clock?: { now: number }
	/** How a wait before asking a peer again ends; by default the clock jumps ahead at once. */
	delay?: (ms: number) => Promise<void>
	/** Whether MagicDNS names resolve here, asked on every probe (default: yes). */
	resolves?: () => boolean
	/** The platform the worker believes it runs on (default linux). */
	platform?: NodeJS.Platform
	/** The worker's environment (default empty). */
	env?: NodeJS.ProcessEnv
	/** Run the real Tailscale client on this runner instead of using the fake client. */
	tailscaleRun?: CommandRunner
}

async function harness(options: Options = {}): Promise<Harness> {
	const ts = fakeTailscale(options.status ?? status)
	const cli = options.cli ?? fakeOrca()
	const calls: Harness['calls'] = { hello: [], tcp: [], link: [] }
	const settled: TailnetSnapshot[] = []
	const waiters: { count: number; resolve: (s: TailnetSnapshot) => void }[] = []
	const clock = options.clock ?? { now: 1_795_000_000_000 }
	const delays: number[] = []
	const tailscaleClients: Harness['tailscaleClients'] = []
	const ports: number[] = []
	const starts: string[] = []
	let open = 0
	let handlerSeen: BeaconHandler | null = null

	const deps: WorkerDeps = {
		inert: false,
		disableTimers: options.intervalMs === undefined,
		intervalMs: options.intervalMs,
		platform: options.platform ?? 'linux',
		env: options.env ?? {},
		execPath: '/usr/bin/node',
		now: () => clock.now,
		tailscale: options.tailscaleRun
			? undefined
			: (binary, env) => {
					tailscaleClients.push({ binary, env })
					return ts
				},
		run: options.tailscaleRun,
		orcaCli: () => cli,
		probeTcp: async (host) => {
			calls.tcp.push(host)
			return { open: true, latencyMs: 7 }
		},
		resolvesTo: async () => options.resolves?.() ?? true,
		delay: async (ms) => {
			delays.push(ms)
			if (options.delay) {
				return options.delay(ms)
			}
			clock.now += ms
		},
		fetchHello: async (ip) => {
			calls.hello.push(ip)
			return options.hello?.(ip) ?? helloOk()
		},
		requestLink: async (ip, port, address) => {
			calls.link.push({ ip, port, address })
			return (await options.link?.(ip, address)) ?? { kind: 'ok', link: fakeLink(`ws://${address}:6768`) }
		},
		startBeacon: async (handler, addresses, port): Promise<BeaconListener> => {
			handlerSeen = handler
			starts.push(...addresses)
			if (options.bindGate?.promise) {
				await options.bindGate.promise
			}
			const failing = addresses.filter((a) => (options.failBind?.get(a) ?? 0) > 0)
			for (const a of failing) {
				options.failBind?.set(a, (options.failBind.get(a) ?? 1) - 1)
			}
			const bound = addresses.filter((a) => !failing.includes(a))
			const errors = failing.map((a) => `port ${port} is already in use on ${a}`)
			if (bound.length === 0) {
				return { port, addresses: [], errors, close: async () => undefined }
			}
			let server: Server | null = null
			if (options.realBeacon) {
				const s = createServer(handler)
				await new Promise<void>((resolve) => s.listen({ host: '127.0.0.1', port: 0 }, () => resolve()))
				const address = s.address()
				ports.push(typeof address === 'object' && address ? address.port : 0)
				server = s
			}
			open += 1
			let closed = false
			return {
				port,
				addresses: bound,
				errors,
				close: async () => {
					if (closed) {
						return
					}
					closed = true
					open -= 1
					if (server) {
						const s = server
						await new Promise<void>((resolve) => {
							s.close(() => resolve())
							s.closeAllConnections?.()
						})
					}
				}
			}
		},
		allowNonTailnetBeaconCallers: options.realBeacon === true,
		cleanupWaitMs: options.cleanupWaitMs,
		onSettled: (snapshot) => {
			settled.push(snapshot)
			for (const w of [...waiters]) {
				if (settled.length >= w.count) {
					waiters.splice(waiters.indexOf(w), 1)
					w.resolve(snapshot)
				}
			}
		}
	}
	const host = mockHost({ settings: options.settings ?? {}, storage: options.storage ?? {} })
	const worker = await mountWorker({ default: createWorkerActivator(deps), deactivate }, { host })
	const waitFor = (count: number) =>
		settled.length >= count
			? Promise.resolve(settled[count - 1])
			: new Promise<TailnetSnapshot>((resolve, reject) => {
					const timer = setTimeout(() => reject(new Error(`timed out waiting for settle #${count}`)), 5000)
					waiters.push({
						count,
						resolve: (s) => {
							clearTimeout(timer)
							resolve(s)
						}
					})
				})
	const setSetting = async (key: string, value: JsonValue) => {
		const view = await mount(
			{
				setup: () => {
					void settings.set(key, value)
				},
				default: () => null
			},
			{ host }
		)
		await view.settled()
		await view.unmount()
		await settle()
	}
	return {
		worker,
		host,
		ts,
		cli,
		calls,
		settled,
		waitFor,
		clock,
		delays,
		tailscaleClients,
		beaconPort: () => ports[0] ?? 0,
		beacon: {
			starts,
			open: () => open,
			handler: () => {
				if (!handlerSeen) throw new Error('the worker has not started its beacon')
				return handlerSeen
			}
		},
		setSetting
	}
}

function peer(snapshot: TailnetSnapshot, name: string) {
	const found = snapshot.peers.find((p) => p.name === name)
	if (!found) throw new Error(`${name} missing from the snapshot`)
	return found
}

/** Access links may only ever reach the `orca environment add` call. */
function assertNoSecrets(h: Harness): void {
	const text = JSON.stringify({
		logs: h.worker.logs,
		posts: h.worker.posts,
		storage: h.host.data().storage,
		calls: h.host.calls,
		cliCalls: h.cli.calls
	})
	assert.ok(!text.includes(FAKE_TOKEN), 'an access link leaked into logs, posts, storage or host calls')
}

test('finds a peer, waits for one Pair press, then pairs it by MagicDNS name', async () => {
	const h = await harness()
	try {
		const first = await h.waitFor(1)
		const b = peer(first, 'host-b')
		assert.equal(b.status, 'needs-approval')
		assert.equal(b.canApprove, true)
		assert.equal(h.calls.link.length, 0, 'nothing is requested before approval')
		assert.equal(b.orca, 'yes')

		const answer = await h.worker.request('tailnet.approve', { peerId: B.id })
		assert.equal(peer(answer, 'host-b').approved, true)
		const after = await h.waitFor(2)
		assert.deepEqual(h.calls.link, [{ ip: '100.64.0.2', port: 6767, address: 'host-b.tail0000.ts.net' }])
		assert.deepEqual(
			h.cli.calls.filter((c) => c.op === 'add'),
			[{ op: 'add', args: ['host-b'] }]
		)
		const paired = peer(after, 'host-b')
		assert.equal(paired.status, 'paired')
		assert.equal(paired.environment?.addressState, 'magicdns')
		assert.equal(paired.environment?.endpoint, 'ws://host-b.tail0000.ts.net:6768')

		await new Promise((r) => setTimeout(r, 700))
		const saved = h.host.data().storage[STATE_KEY] as PersistedState
		assert.ok(saved.approved[B.id])
		assert.equal(saved.pairings[B.id]?.envName, 'host-b')
		const notes = h.host.callsOf('notifications.show') as { body: string }[]
		assert.ok(notes.some((n) => n.body.includes('Paired with host-b')))
		const bars = h.host.callsOf('statusBar.update') as { text: string }[]
		assert.equal(bars[bars.length - 1].text, 'Tailnet: 1 paired')
		assertNoSecrets(h)
		assert.deepEqual(h.worker.refusals, [])
	} finally {
		await h.worker.deactivate()
	}
})

test('never probes or pairs untrusted, shared-in, offline or Mullvad peers', async () => {
	const h = await harness({ settings: { autoApprove: true } })
	try {
		const snap = await h.waitFor(1)
		assert.deepEqual(h.calls.hello, ['100.64.0.2'], 'only host-b is trusted and online')
		assert.equal(peer(snap, 'host-d').status, 'untrusted')
		assert.equal(peer(snap, 'host-e').status, 'untrusted')
		assert.equal(peer(snap, 'host-f').status, 'offline')
		assert.equal(peer(snap, 'us-test-wg-001').status, 'untrusted')
		// autoApprove paired host-b in the same scan.
		assert.equal(peer(snap, 'host-b').status, 'paired')
		assert.equal(h.calls.link.length, 1)
	} finally {
		await h.worker.deactivate()
	}
})

test('allowed tags extend trust to tagged machines', async () => {
	const h = await harness({ settings: { allowedTags: 'tag:orca' } })
	try {
		await h.waitFor(1)
		assert.deepEqual(h.calls.hello.sort(), ['100.64.0.2', '100.64.0.3'])
	} finally {
		await h.worker.deactivate()
	}
})

test('waits for the peer to approve, and asks again once it has', async () => {
	let approvedThere = false
	const h = await harness({
		settings: { autoApprove: true },
		hello: () => helloOk(approvedThere),
		link: (_ip, address) =>
			approvedThere ? { kind: 'ok', link: fakeLink(`ws://${address}:6768`) } : { kind: 'pending' }
	})
	try {
		const first = await h.waitFor(1)
		assert.equal(peer(first, 'host-b').status, 'waiting-for-peer')
		assert.equal(h.cli.calls.filter((c) => c.op === 'add').length, 0)

		await h.worker.command('tailnetPair.scanNow')
		await h.waitFor(2)
		assert.equal(h.calls.link.length, 1, 'no second request while the peer still says no')

		approvedThere = true
		await h.worker.command('tailnetPair.scanNow')
		const done = await h.waitFor(3)
		assert.equal(peer(done, 'host-b').status, 'paired')
		assertNoSecrets(h)
	} finally {
		await h.worker.deactivate()
	}
})

test('a link for another address is refused and retried later', async () => {
	const h = await harness({
		settings: { autoApprove: true },
		link: () => ({ kind: 'ok', link: fakeLink('ws://100.64.0.66:6768') })
	})
	try {
		const snap = await h.waitFor(1)
		const b = peer(snap, 'host-b')
		assert.equal(b.status, 'error')
		assert.match(b.message, /not the peer/)
		assert.equal(h.cli.calls.filter((c) => c.op === 'add').length, 0)
		assertNoSecrets(h)
	} finally {
		await h.worker.deactivate()
	}
})

test('a server Orca already saved under another name is not paired twice', async () => {
	const { OrcaCliError } = await import('./orca-cli.ts')
	const tunnel = { id: 'env-tunnel', name: 'build box', endpoint: 'ws://127.0.0.1:16768', runtimeId: null, managed: false }
	const cli = fakeOrca([tunnel])
	cli.addError = new OrcaCliError('already-paired', 'This server is already saved as "build box".', 'build box')
	const h = await harness({ cli, settings: { autoApprove: true } })
	try {
		const snap = await h.waitFor(1)
		const b = peer(snap, 'host-b')
		assert.equal(b.status, 'paired')
		assert.match(b.message, /build box/)
		await h.worker.command('tailnetPair.scanNow')
		await h.waitFor(2)
		assert.equal(h.cli.calls.filter((c) => c.op === 'add').length, 1, 'remembered; never retried')

		// Once that environment is removed in Orca, the peer is paired again.
		h.cli.environments = []
		h.cli.addError = null
		await h.worker.command('tailnetPair.scanNow')
		const again = await h.waitFor(3)
		assert.equal(h.cli.calls.filter((c) => c.op === 'add').length, 2)
		assert.equal(peer(again, 'host-b').environment?.addressState, 'magicdns')
	} finally {
		await h.worker.deactivate()
	}
})

test('a re-added machine whose old entry Orca recognizes is flagged for repair, not shown as paired', async () => {
	const { OrcaCliError } = await import('./orca-cli.ts')
	const old = { id: 'env-old', name: 'Work Laptop', endpoint: 'ws://100.64.0.250:6768', runtimeId: null, managed: false }
	const cli = fakeOrca([old])
	cli.addError = new OrcaCliError('already-paired', 'This server is already saved as "Work Laptop".', 'Work Laptop')
	const h = await harness({ cli, settings: { autoApprove: true } })
	try {
		const snap = await h.waitFor(1)
		const b = peer(snap, 'host-b')
		assert.equal(b.status, 'needs-repair')
		assert.equal(b.environment?.name, 'Work Laptop')
		assert.equal(b.environment?.verified, true, "Orca's own key match identifies it")
		assert.equal(b.canRepair, true)

		h.cli.addError = null
		await h.worker.request('tailnet.repair', {
			peerId: B.id,
			envId: 'env-old',
			endpoint: 'ws://100.64.0.250:6768',
			confirm: true
		})
		const done = await h.waitFor(2)
		assert.equal(peer(done, 'host-b').status, 'paired')
		assert.equal(peer(done, 'host-b').environment?.name, 'Work Laptop', 'the name is kept')
		assertNoSecrets(h)
	} finally {
		await h.worker.deactivate()
	}
})

test('state and the status bar are written only when something changes', async () => {
	const h = await harness()
	try {
		await h.waitFor(1)
		await settle()
		await new Promise((r) => setTimeout(r, 700))
		const writes = h.host.callsOf('storage.set').length
		const bars = h.host.callsOf('statusBar.update').length
		const posts = h.worker.posts.length
		assert.equal(writes, 1, 'the first scan records the peers once')
		for (let i = 2; i <= 4; i++) {
			h.clock.now += 60_000
			const answer = await h.worker.request('tailnet.scan')
			assert.equal(answer.scanning, true, 'Scan now answers at once, already marked as scanning')
			await h.waitFor(i)
		}
		await new Promise((r) => setTimeout(r, 700))
		assert.equal(h.host.callsOf('storage.set').length, writes, 'unchanged scans write nothing')
		assert.equal(h.host.callsOf('statusBar.update').length, bars, 'unchanged scans leave the status bar alone')
		assert.ok(h.worker.posts.length >= posts)
	} finally {
		await h.worker.deactivate()
	}
})

test('background scans that find nothing new post, write and update nothing', async () => {
	const h = await harness({ intervalMs: 40 })
	try {
		await h.waitFor(1)
		await new Promise((r) => setTimeout(r, 700))
		const posts = h.worker.posts.length
		const writes = h.host.callsOf('storage.set').length
		const bars = h.host.callsOf('statusBar.update').length
		const before = h.settled.length
		await h.waitFor(before + 5)
		await new Promise((r) => setTimeout(r, 600))
		assert.ok(h.settled.length >= before + 5, 'the timer kept scanning')
		assert.equal(h.worker.posts.length, posts, 'no panel posts')
		assert.equal(h.host.callsOf('storage.set').length, writes, 'no storage writes')
		assert.equal(h.host.callsOf('statusBar.update').length, bars, 'no status bar updates')
	} finally {
		await h.worker.deactivate()
	}
})

/** Plugin storage that already knows Orca saved host-b's server as `envName`. */
function knownAsStorage(envName: string): Record<string, JsonValue> {
	return {
		[STATE_KEY]: {
			version: 1,
			approved: {},
			ignored: {},
			requests: {},
			addresses: {},
			pairings: {},
			knownAs: { [B.id]: { envName, at: 1 } }
		}
	}
}

test('a stale guess is checked with Orca first; Repair then needs confirmation and removes and re-adds', async () => {
	const { OrcaCliError } = await import('./orca-cli.ts')
	const cli = fakeOrca([
		{ id: 'env-old', name: 'host-b', endpoint: 'ws://100.64.0.99:6768', runtimeId: null, managed: false }
	])
	cli.addErrors = [new OrcaCliError('already-paired', 'This server is already saved as "host-b".', 'host-b')]
	const h = await harness({ cli, settings: { autoApprove: true } })
	try {
		const first = await h.waitFor(1)
		const b = peer(first, 'host-b')
		assert.equal(b.status, 'needs-repair', 'pairing let Orca name env-old as the same server')
		assert.equal(b.environment?.verified, true)
		assert.equal(b.canRepair, true)
		assert.equal(h.cli.calls.filter((c) => c.op === 'rm').length, 0, 'never removed automatically')

		await assert.rejects(
			h.worker.request('tailnet.repair', { peerId: B.id, envId: 'env-old', endpoint: 'ws://100.64.0.99:6768', confirm: false }),
			(e) => (e as { code?: string }).code === 'invalid_params'
		)
		await assert.rejects(
			h.worker.request('tailnet.repair', { peerId: B.id, envId: 'env-other', endpoint: 'ws://100.64.0.99:6768', confirm: true }),
			(e) => (e as { code?: string }).code === 'conflict'
		)
		assert.equal(h.cli.calls.filter((c) => c.op === 'rm').length, 0)

		const pending = await h.worker.request('tailnet.repair', {
			peerId: B.id,
			envId: 'env-old',
			endpoint: 'ws://100.64.0.99:6768',
			confirm: true
		})
		assert.equal(peer(pending, 'host-b').status, 'pairing')
		const done = await h.waitFor(2)
		const ops = h.cli.calls.filter((c) => c.op === 'rm' || c.op === 'add').slice(1)
		assert.deepEqual(ops, [
			{ op: 'rm', args: ['env-old'] },
			{ op: 'add', args: ['host-b'] }
		])
		const repaired = peer(done, 'host-b')
		assert.equal(repaired.status, 'paired')
		assert.equal(repaired.environment?.addressState, 'magicdns')
		assert.notEqual(repaired.environment?.id, 'env-old')
		assertNoSecrets(h)
	} finally {
		await h.worker.deactivate()
	}
})

test('repair waits for the peer to approve this machine first', async () => {
	const cli = fakeOrca([
		{ id: 'env-old', name: 'host-b', endpoint: 'ws://100.64.0.99:6768', runtimeId: null, managed: false }
	])
	const h = await harness({ cli, storage: knownAsStorage('host-b'), link: () => ({ kind: 'pending' }) })
	try {
		await h.waitFor(1)
		await h.worker.request('tailnet.repair', {
			peerId: B.id,
			envId: 'env-old',
			endpoint: 'ws://100.64.0.99:6768',
			confirm: true
		})
		const done = await h.waitFor(2)
		const b = peer(done, 'host-b')
		assert.equal(b.status, 'needs-repair')
		assert.match(b.lastError ?? '', /Approve this machine/)
		assert.equal(h.cli.calls.filter((c) => c.op === 'rm').length, 0, 'nothing is removed without a new link')
	} finally {
		await h.worker.deactivate()
	}
})

test('a queued repair is bound to the environment that was confirmed (finding 5)', async () => {
	const confirmed = { id: 'env-confirmed', name: 'host-b', endpoint: 'ws://100.64.0.99:6768', runtimeId: null, managed: false }
	const other = { id: 'env-other', name: 'host-b ip', endpoint: 'ws://100.64.0.2:6768', runtimeId: null, managed: false }
	// What changes in Orca between the confirmation and the queued repair, and what may be removed.
	const cases: { what: string; change: (cli: FakeOrca) => void; removed: string[] }[] = [
		{
			what: 'it is gone and another entry took its name',
			change: (cli) => {
				cli.environments = [{ ...confirmed, id: 'env-not-confirmed', endpoint: 'ws://100.64.0.98:6768' }]
			},
			removed: []
		},
		{ what: 'another entry became the best match', change: (cli) => void cli.environments.push(other), removed: [] },
		{
			what: 'its endpoint changed',
			change: (cli) => {
				cli.environments = [{ ...confirmed, endpoint: 'ws://100.64.0.98:6768' }]
			},
			removed: []
		},
		{ what: 'nothing changed', change: () => undefined, removed: ['env-confirmed'] }
	]
	for (const { what, change, removed } of cases) {
		const h = await harness({ cli: fakeOrca([confirmed]), storage: knownAsStorage('host-b') })
		try {
			assert.equal(peer(await h.waitFor(1), 'host-b').environment?.id, 'env-confirmed')
			// A scan is in flight, waiting on `orca environment list`.
			const hold = gate()
			h.cli.listGate = hold.promise
			const listsBefore = h.cli.calls.filter((c) => c.op === 'list').length
			await h.worker.request('tailnet.scan')
			await until(() => h.cli.calls.filter((c) => c.op === 'list').length > listsBefore)
			// The person confirms what the panel shows: env-confirmed.
			await h.worker.request('tailnet.repair', {
				peerId: B.id,
				envId: 'env-confirmed',
				endpoint: confirmed.endpoint,
				confirm: true
			})
			change(h.cli)
			h.cli.listGate = null
			hold.open()
			const done = peer(await h.waitFor(3), 'host-b')
			assert.deepEqual(
				h.cli.calls.filter((c) => c.op === 'rm').map((c) => c.args[0]),
				removed,
				`${what}: only the confirmed environment, unchanged, is ever removed`
			)
			if (removed.length === 0) {
				assert.match(done.lastError ?? '', /changed since you confirmed/, what)
			} else {
				assert.equal(done.environment?.addressState, 'magicdns', what)
			}
		} finally {
			await h.worker.deactivate()
		}
	}
})

test('repairing an entry tied only by address asks Orca before removing it (finding 4)', async () => {
	const { OrcaCliError } = await import('./orca-cli.ts')
	const byIp = { id: 'env-ip', name: 'host-b', endpoint: 'ws://100.64.0.2:6768', runtimeId: null, managed: false }

	// Orca says the peer's server is a different one: env-ip is kept.
	const other = await harness({ cli: fakeOrca([byIp]) })
	try {
		const first = await other.waitFor(1)
		assert.equal(peer(first, 'host-b').canRepair, true, 'an IP pairing may move to the MagicDNS name')
		await other.worker.request('tailnet.repair', { peerId: B.id, envId: 'env-ip', endpoint: byIp.endpoint, confirm: true })
		const done = await other.waitFor(2)
		assert.deepEqual(other.cli.calls.filter((c) => c.op === 'rm'), [], 'not the same server: never removed')
		assert.ok(other.cli.environments.some((e) => e.id === 'env-ip'))
		assert.match(peer(done, 'host-b').lastError ?? '', /Kept host-b/)
	} finally {
		await other.worker.deactivate()
	}

	// Orca names env-ip as the same server: then it is replaced.
	const cli = fakeOrca([byIp])
	cli.addErrors = [new OrcaCliError('already-paired', 'This server is already saved as "host-b".', 'host-b')]
	const same = await harness({ cli })
	try {
		await same.waitFor(1)
		await same.worker.request('tailnet.repair', { peerId: B.id, envId: 'env-ip', endpoint: byIp.endpoint, confirm: true })
		const done = await same.waitFor(2)
		assert.deepEqual(same.cli.calls.filter((c) => c.op === 'rm'), [{ op: 'rm', args: ['env-ip'] }])
		assert.equal(peer(done, 'host-b').environment?.addressState, 'magicdns')
	} finally {
		await same.worker.deactivate()
	}
})

test('a runtime id a peer claims never points Repair at another server (finding 4)', async () => {
	const dEnv = { id: 'env-d', name: 'host-d', endpoint: 'ws://host-d.tail0000.ts.net:6768', runtimeId: 'runtime-d', managed: false }
	const h = await harness({
		cli: fakeOrca([dEnv]),
		hello: () => ({ kind: 'ok', hello: { version: '0.0.1', runtimeId: 'runtime-d', approvedYou: true, pairedWithYou: false } })
	})
	try {
		const snap = await h.waitFor(1)
		const b = peer(snap, 'host-b')
		assert.equal(b.environment, null, "host-d's environment is not host-b's")
		assert.equal(b.canRepair, false)
		await assert.rejects(
			h.worker.request('tailnet.repair', { peerId: B.id, envId: 'env-d', endpoint: dEnv.endpoint, confirm: true }),
			(e) => (e as { code?: string }).code === 'conflict'
		)
		assert.deepEqual(h.cli.calls.filter((c) => c.op === 'rm'), [])
	} finally {
		await h.worker.deactivate()
	}
})

test('ignore stops pairing with a peer', async () => {
	const h = await harness()
	try {
		await h.waitFor(1)
		const snap = await h.worker.request('tailnet.ignore', { peerId: B.id })
		assert.equal(peer(snap, 'host-b').status, 'ignored')
		await h.worker.request('tailnet.scan')
		await h.waitFor(2)
		assert.equal(h.calls.link.length, 0)
		assert.equal(h.calls.hello.length, 1, 'an ignored peer is not probed again')
		const back = await h.worker.request('tailnet.unignore', { peerId: B.id })
		assert.notEqual(peer(back, 'host-b').status, 'ignored')
		await assert.rejects(h.worker.request('tailnet.approve', { peerId: 'nope' }))
	} finally {
		await h.worker.deactivate()
	}
})

test('the beacon records a request from an unapproved peer and serves an approved one', async () => {
	const h = await harness({ realBeacon: true })
	try {
		await h.waitFor(1)
		h.ts.whoisValues.set('127.0.0.1', { nodeId: B.id, userId: B.userId, tags: [] })
		const port = h.beaconPort()
		const body = { protocol: BEACON_PROTOCOL, address: 'host-a.tail0000.ts.net' }

		const hello = await httpJson('127.0.0.1', port, 'GET', '/v1/hello', undefined, 2000)
		assert.equal(hello.status, 200)

		const pending = await httpJson('127.0.0.1', port, 'POST', '/v1/pair', body, 2000)
		assert.deepEqual('json' in pending ? pending.json : null, { status: 'pending-approval' })
		await settle()
		const asked = h.worker.posts[h.worker.posts.length - 1].payload as TailnetSnapshot
		assert.equal(peer(asked, 'host-b').requestedAt !== null, true)
		const notes = h.host.callsOf('notifications.show') as { body: string }[]
		assert.ok(notes.some((n) => n.body.includes('host-b wants to pair')))
		assert.deepEqual(h.cli.mintedFor, [])

		await h.worker.request('tailnet.approve', { peerId: B.id })
		await h.waitFor(2)
		const served = await httpJson('127.0.0.1', port, 'POST', '/v1/pair', body, 2000)
		assert.equal(served.status, 200)
		assert.deepEqual(h.cli.mintedFor, ['host-a.tail0000.ts.net'])

		// whois answers are cached for five minutes per address.
		h.clock.now += 6 * 60 * 1000
		h.ts.whoisValues.set('127.0.0.1', { nodeId: node(status, 'host-d').id, userId: 1002, tags: [] })
		const stranger = await httpJson('127.0.0.1', port, 'POST', '/v1/pair', body, 2000)
		assert.equal(stranger.status, 403)
		assert.deepEqual(h.cli.mintedFor, ['host-a.tail0000.ts.net'])
		assertNoSecrets(h)
	} finally {
		await h.worker.deactivate()
	}
})

test('reports Tailscale being stopped and closes the beacon', async () => {
	const { parseStatus } = await import('./tailscale.ts')
	const { fixture } = await import('./test-helpers.ts')
	const h = await harness({ status: parseStatus(fixture('tailscale-status-stopped.json')) })
	try {
		const snap = await h.waitFor(1)
		assert.equal(snap.tailscale.state, 'stopped')
		assert.equal(snap.beacon.listening, false)
		assert.equal(h.calls.hello.length, 0)
		const bars = h.host.callsOf('statusBar.update') as { text: string }[]
		assert.equal(bars[bars.length - 1].text, 'Tailnet: offline')
	} finally {
		await h.worker.deactivate()
	}
})

test('turned off in settings: no scanning and no listening', async () => {
	const h = await harness({ settings: { enabled: false } })
	try {
		const snap = await h.waitFor(1)
		assert.equal(snap.enabled, false)
		assert.equal(h.ts.statusCalls, 0)
		assert.equal(h.calls.hello.length, 0)
	} finally {
		await h.worker.deactivate()
	}
})

test('under plugin test and check the real worker stays inert', async () => {
	if (!process.env.ORCA_PLUGIN_TEST_ROOT) {
		// Only safe to mount the real worker where Orca marks the run as a test.
		return
	}
	const host = mockHost()
	const worker = await mountWorker(main, { host })
	try {
		await settle()
		const snap = await worker.request('tailnet.state')
		assert.match(snap.tailscale.message, /off in this test run/)
		assert.match(String(await worker.command('tailnetPair.scanNow')), /off in this test run/)
		assert.deepEqual(worker.refusals, [])
	} finally {
		await worker.deactivate()
	}
})

test('turning pairing off closes the port at once, even while a scan is stuck (finding 3)', async () => {
	const h = await harness({ realBeacon: true, settings: { autoApprove: true } })
	try {
		await h.waitFor(1)
		h.ts.whoisValues.set('127.0.0.1', { nodeId: B.id, userId: B.userId, tags: [] })
		const port = h.beaconPort()
		const startsBefore = h.beacon.starts.length
		// The next scan hangs in `orca environment list`.
		const hold = gate()
		h.cli.listGate = hold.promise
		const listsBefore = h.cli.calls.filter((c) => c.op === 'list').length
		await h.worker.request('tailnet.scan')
		await until(() => h.cli.calls.filter((c) => c.op === 'list').length > listsBefore)

		await h.setSetting('enabled', false)
		assert.equal(h.beacon.open(), 0, 'closed without waiting for the stuck scan')
		const body = { protocol: BEACON_PROTOCOL, address: 'host-a.tail0000.ts.net' }
		const answer = await httpJson('127.0.0.1', port, 'POST', '/v1/pair', body, 2000)
		assert.notEqual(answer.status, 200)
		assert.deepEqual(h.cli.mintedFor, [], 'no link made after pairing was turned off')

		h.cli.listGate = null
		hold.open()
		await h.waitFor(2)
		assert.equal(h.beacon.starts.length, startsBefore, 'the scan did not reopen the port')
		assert.equal(h.beacon.open(), 0)
		assert.equal(h.cli.calls.filter((c) => c.op === 'add').length, 1, 'only the pairing from before it was turned off')
	} finally {
		await h.worker.deactivate()
	}
})

test('deactivation stops a scan in flight from reopening the port (finding 3)', async () => {
	const h = await harness()
	await h.waitFor(1)
	const startsBefore = h.beacon.starts.length
	assert.ok(h.beacon.open() > 0)
	const hold = gate()
	h.ts.statusGate = hold.promise
	await h.worker.request('tailnet.scan')
	await until(() => h.ts.statusCalls >= 2)
	const done = h.worker.deactivate()
	await settle()
	hold.open()
	await done
	assert.equal(h.beacon.starts.length, startsBefore, 'no listener bound after cleanup began')
	assert.equal(h.beacon.open(), 0, 'and none left open')
})

test('Ignore cancels an outbound pairing already waiting for its link (finding 3)', async () => {
	const hold = gate()
	const h = await harness({
		link: async (_ip, address) => {
			await hold.promise
			return { kind: 'ok', link: fakeLink(`ws://${address}:6768`) }
		}
	})
	try {
		await h.waitFor(1)
		await h.worker.request('tailnet.approve', { peerId: B.id })
		await until(() => h.calls.link.length === 1)
		await h.worker.request('tailnet.ignore', { peerId: B.id })
		hold.open()
		const done = await h.waitFor(2)
		assert.equal(h.cli.calls.filter((c) => c.op === 'add').length, 0, 'the link that arrived late was not saved')
		assert.equal(peer(done, 'host-b').status, 'ignored')
	} finally {
		await h.worker.deactivate()
	}
})

test('concurrent requests share one whois and one status lookup (finding 6)', async () => {
	const h = await harness({ realBeacon: true })
	try {
		await h.waitFor(1)
		const port = h.beaconPort()
		h.ts.whoisValues.set('127.0.0.1', { nodeId: B.id, userId: B.userId, tags: [] })
		const hold = gate()
		h.ts.whoisGate = hold.promise
		const whoisBefore = h.ts.whoisCalls
		const burst = Array.from({ length: 8 }, () => httpJson('127.0.0.1', port, 'GET', '/v1/hello', undefined, 5000))
		await until(() => h.ts.whoisCalls > whoisBefore)
		await new Promise((r) => setTimeout(r, 100))
		assert.equal(h.ts.whoisCalls - whoisBefore, 1, 'one tailscale whois for eight requests')
		h.ts.whoisGate = null
		hold.open()
		assert.ok((await Promise.all(burst)).every((a) => a.status === 200))

		// A stale status is refreshed once for everyone waiting on it.
		h.clock.now += 31_000
		const statusHold = gate()
		h.ts.statusGate = statusHold.promise
		const statusBefore = h.ts.statusCalls
		const second = Array.from({ length: 8 }, () => httpJson('127.0.0.1', port, 'GET', '/v1/hello', undefined, 5000))
		await until(() => h.ts.statusCalls > statusBefore)
		await new Promise((r) => setTimeout(r, 100))
		assert.equal(h.ts.statusCalls - statusBefore, 1, 'one tailscale status for eight requests')
		h.ts.statusGate = null
		statusHold.open()
		assert.ok((await Promise.all(second)).every((a) => a.status === 200))
	} finally {
		await h.worker.deactivate()
	}
})

test('a peer this machine already saved can be approved to pair back, without a duplicate (finding 7)', async () => {
	const saved = { id: 'env-b', name: 'host-b', endpoint: 'ws://host-b.tail0000.ts.net:6768', runtimeId: null, managed: false }
	const h = await harness({ cli: fakeOrca([saved]), realBeacon: true })
	try {
		const first = await h.waitFor(1)
		// host-b reports it has not saved this machine, so approval is asked for here already,
		// before host-b asks (it asks only once it approved this machine).
		const oneWay = peer(first, 'host-b')
		assert.equal(oneWay.status, 'needs-approval')
		assert.match(oneWay.message, /host-b has not saved this machine/)
		assert.equal(oneWay.canApprove, true)
		h.ts.whoisValues.set('127.0.0.1', { nodeId: B.id, userId: B.userId, tags: [] })
		const port = h.beaconPort()
		const body = { protocol: BEACON_PROTOCOL, address: 'host-a.tail0000.ts.net' }

		const pending = await httpJson('127.0.0.1', port, 'POST', '/v1/pair', body, 2000)
		assert.deepEqual('json' in pending ? pending.json : null, { status: 'pending-approval' })
		await settle()
		const asked = h.worker.posts[h.worker.posts.length - 1].payload as TailnetSnapshot
		const b = peer(asked, 'host-b')
		assert.equal(b.status, 'needs-approval')
		assert.match(b.message, /asked to pair with this machine too/)
		assert.equal(b.canApprove, true)
		assert.equal(b.environment?.id, 'env-b')

		await h.worker.request('tailnet.approve', { peerId: B.id })
		await h.waitFor(2)
		const served = await httpJson('127.0.0.1', port, 'POST', '/v1/pair', body, 2000)
		assert.equal(served.status, 200)
		assert.equal(h.cli.calls.filter((c) => c.op === 'add').length, 0, 'host-b is not saved a second time')
	} finally {
		await h.worker.deactivate()
	}
})

test('an address that failed to bind is retried later while the others keep serving (finding 8)', async () => {
	const failBind = new Map([['100.64.0.1', 1]])
	const h = await harness({ failBind })
	try {
		const first = await h.waitFor(1)
		assert.equal(first.beacon.listening, true)
		assert.deepEqual(first.beacon.addresses, ['fd7a:115c:a1e0::1'])
		assert.match(first.beacon.message, /retrying/)
		const attempts = () => h.beacon.starts.filter((a) => a === '100.64.0.1').length
		assert.equal(attempts(), 1)

		await h.worker.request('tailnet.scan')
		await h.waitFor(2)
		assert.equal(attempts(), 1, 'not before its retry delay')

		h.clock.now += 31_000
		await h.worker.request('tailnet.scan')
		const third = await h.waitFor(3)
		assert.equal(attempts(), 2)
		assert.deepEqual([...third.beacon.addresses].sort(), ['100.64.0.1', 'fd7a:115c:a1e0::1'])
		assert.equal(h.beacon.open(), 2)
	} finally {
		await h.worker.deactivate()
	}
})

test('a listener that finishes binding after deactivation is closed at once (finding 3)', async () => {
	const hold = gate()
	const bindGate = { promise: hold.promise as Promise<void> | null }
	// Deactivation gives up waiting before the bind finishes.
	const h = await harness({ bindGate, cleanupWaitMs: 10 })
	await until(() => h.beacon.starts.length > 0)
	await h.worker.deactivate()
	bindGate.promise = null
	hold.open()
	await until(() => h.beacon.starts.length >= 2 || h.settled.length > 0, 1000).catch(() => undefined)
	await new Promise((r) => setTimeout(r, 100))
	assert.equal(h.beacon.open(), 0, 'the late listener was closed, not left serving')
})

// ---- a peer that is busy or makes one link every few seconds --------------------------------

/**
 * host-b's real beacon on 127.0.0.1, sharing the test clock, reached with the real requestLink.
 * Its `orca pair` takes `mintMs`. `answers` lists what each link request got.
 */
async function peerBeacon(clock: { now: number }, mintMs: number) {
	const caller: BeaconCaller = {
		node: status.self as TailnetNode,
		trusted: true,
		approved: true,
		ignored: false,
		pairedWithYou: true
	}
	const mints: string[] = []
	const answers: string[] = []
	const server = createServer(
		createBeaconHandler({
			identify: async () => caller,
			recheck: () => caller,
			isActive: () => true,
			ownAddresses: () => ['host-b.tail0000.ts.net', ...B.ips],
			mintLink: async (address) => {
				clock.now += mintMs
				mints.push(address)
				return fakeLink(`ws://${address}:6768`)
			},
			onPairRequest: () => undefined,
			onLinkServed: () => undefined,
			runtimeId: () => 'runtime-b',
			log: () => undefined,
			now: () => clock.now,
			allowNonTailnetSources: true
		})
	)
	await new Promise<void>((resolve) => server.listen({ host: '127.0.0.1', port: 0 }, () => resolve()))
	const bound = server.address()
	const port = typeof bound === 'object' && bound ? bound.port : 0
	return {
		mints,
		answers,
		link: async (_ip: string, address: string): Promise<LinkResult> => {
			const result = await realRequestLink('127.0.0.1', port, address, 5000)
			answers.push(result.kind)
			return result
		},
		close: () =>
			new Promise<void>((resolve) => {
				server.close(() => resolve())
				server.closeAllConnections?.()
			})
	}
}

const repairOf = (envId: string, endpoint: string) => ({ peerId: B.id, envId, endpoint, confirm: true })

test("repairing an IP pairing waits out the peer's one link per 5 s for its second link", async () => {
	// The verifier's reproduction: `orca pair` takes 1.5 s on the peer and `environment add` 1 s
	// here, so the second link is asked for 2.5 s after the first.
	const clock = { now: 1_795_000_000_000 }
	const peerB = await peerBeacon(clock, 1_500)
	const byIp = { id: 'env-ip', name: 'host-b', endpoint: 'ws://100.64.0.2:6768', runtimeId: null, managed: false }
	const cli = fakeOrca([byIp])
	cli.addErrors = [new OrcaCliError('already-paired', 'This server is already saved as "host-b".', 'host-b')]
	const add = cli.addEnvironment
	cli.addEnvironment = async (name, link) => {
		clock.now += 1_000
		return add(name, link)
	}
	const h = await harness({ clock, cli, link: peerB.link })
	try {
		assert.equal(peer(await h.waitFor(1), 'host-b').canRepair, true)
		await h.worker.request('tailnet.repair', repairOf('env-ip', byIp.endpoint))
		const done = peer(await h.waitFor(2), 'host-b')
		assert.deepEqual(peerB.answers, ['ok', 'rate-limited', 'ok'], 'asked once more when the peer allowed it')
		assert.deepEqual(h.delays, [MINT_MIN_INTERVAL_MS - 2_500 + 250], 'waited what the peer named, plus a margin')
		assert.equal(peerB.mints.length, 2)
		assert.deepEqual(h.cli.calls.filter((c) => c.op === 'rm'), [{ op: 'rm', args: ['env-ip'] }])
		assert.equal(done.status, 'paired')
		assert.equal(done.environment?.addressState, 'magicdns')
		assert.equal(done.environment?.name, 'host-b')
		assert.equal(done.lastError, null)
		assertNoSecrets(h)
	} finally {
		await h.worker.deactivate()
		await peerB.close()
	}
})

test('a repair that gets no second link says why and removes nothing; the next Repair completes it', async () => {
	const byIp = { id: 'env-ip', name: 'build box', endpoint: 'ws://100.64.0.2:6768', runtimeId: null, managed: false }
	const cli = fakeOrca([byIp])
	cli.addErrors = [new OrcaCliError('already-paired', 'This server is already saved as "build box".', 'build box')]
	let asked = 0
	const h = await harness({
		cli,
		// The second link is refused for 40 minutes, as at the peer's hourly cap.
		link: (_ip, address) =>
			++asked === 2
				? { kind: 'rate-limited', retryAfterMs: 40 * 60_000 }
				: { kind: 'ok', link: fakeLink(`ws://${address}:6768`) }
	})
	try {
		await h.waitFor(1)
		await h.worker.request('tailnet.repair', repairOf('env-ip', byIp.endpoint))
		const stopped = peer(await h.waitFor(2), 'host-b')
		assert.deepEqual(h.cli.calls.filter((c) => c.op === 'rm'), [], 'nothing removed without a second link')
		assert.deepEqual(h.delays, [], 'a 40-minute wait is not sat out')
		assert.equal(
			stopped.lastError,
			"Orca says build box is host-b's server. Nothing was removed: host-b makes only a few access links in a row; it can make the next in about 40 minutes. Press Repair to try again."
		)
		assert.equal(stopped.canRepair, true, 'Repair stays on offer')

		// Orca has named build box as host-b's server, so this Repair needs a single link.
		await h.worker.request('tailnet.repair', repairOf('env-ip', byIp.endpoint))
		const done = peer(await h.waitFor(3), 'host-b')
		assert.equal(asked, 3)
		assert.deepEqual(h.cli.calls.filter((c) => c.op === 'rm'), [{ op: 'rm', args: ['env-ip'] }])
		assert.equal(done.environment?.name, 'build box')
		assert.equal(done.environment?.addressState, 'magicdns')
		assert.equal(done.lastError, null)
	} finally {
		await h.worker.deactivate()
	}
})

test('Ignore ends a repair that waits to ask the peer again, at once', async () => {
	const old = { id: 'env-old', name: 'host-b', endpoint: 'ws://100.64.0.99:6768', runtimeId: null, managed: false }
	const h = await harness({
		cli: fakeOrca([old]),
		storage: knownAsStorage('host-b'),
		link: () => ({ kind: 'rate-limited', retryAfterMs: 4_000 }),
		// Only Ignore (or shutting down) ends this wait.
		delay: () => new Promise<void>(() => undefined)
	})
	try {
		await h.waitFor(1)
		await h.worker.request('tailnet.repair', repairOf('env-old', old.endpoint))
		await until(() => h.delays.length === 1)
		await h.worker.request('tailnet.ignore', { peerId: B.id })
		const done = await h.waitFor(2)
		assert.equal(h.calls.link.length, 1, 'not asked again')
		assert.deepEqual(h.cli.calls.filter((c) => c.op === 'rm'), [])
		assert.equal(peer(done, 'host-b').status, 'ignored')
	} finally {
		await h.worker.deactivate()
	}
})

test('shutting down does not sit out a wait to ask a peer again', async () => {
	const old = { id: 'env-old', name: 'host-b', endpoint: 'ws://100.64.0.99:6768', runtimeId: null, managed: false }
	const h = await harness({
		cli: fakeOrca([old]),
		storage: knownAsStorage('host-b'),
		link: () => ({ kind: 'rate-limited', retryAfterMs: 4_000 }),
		delay: () => new Promise<void>(() => undefined)
	})
	await h.waitFor(1)
	await h.worker.request('tailnet.repair', repairOf('env-old', old.endpoint))
	await until(() => h.delays.length === 1)
	const started = Date.now()
	await h.worker.deactivate()
	assert.ok(Date.now() - started < 2_000, 'not held for the 5 s cleanup wait')
	assert.equal(h.calls.link.length, 1)
	assert.deepEqual(h.cli.calls.filter((c) => c.op === 'rm'), [])
})

test('a link request turned away as busy is asked again after the short wait the peer names', async () => {
	let asked = 0
	const h = await harness({
		settings: { autoApprove: true },
		link: (_ip, address) =>
			++asked === 1 ? { kind: 'busy', retryAfterMs: 2_000 } : { kind: 'ok', link: fakeLink(`ws://${address}:6768`) }
	})
	try {
		const b = peer(await h.waitFor(1), 'host-b')
		assert.equal(b.status, 'paired')
		assert.equal(h.calls.link.length, 2)
		assert.deepEqual(h.delays, [2_250])
	} finally {
		await h.worker.deactivate()
	}
})

test('a hello turned away under load reads as busy, never as Plugin missing', async () => {
	const busy: HelloResult = { kind: 'busy', retryAfterMs: 2_000 }
	let hello: HelloResult = busy
	const h = await harness({ hello: () => hello })
	try {
		const first = peer(await h.waitFor(1), 'host-b')
		assert.equal(first.status, 'busy', 'not orca-only (Plugin missing)')
		assert.equal(first.orca, 'yes')
		assert.equal(first.pluginBusy, true)
		assert.match(first.message, /too busy to answer/)

		hello = helloOk(false)
		await h.worker.request('tailnet.scan')
		assert.equal(peer(await h.waitFor(2), 'host-b').status, 'needs-approval')

		// Busy again: what it said the scan before still stands.
		hello = busy
		await h.worker.request('tailnet.scan')
		const again = peer(await h.waitFor(3), 'host-b')
		assert.equal(again.status, 'needs-approval')
		assert.equal(again.pluginVersion, '0.0.1')
		assert.equal(again.pluginBusy, true)
		assert.equal(again.canApprove, true)
	} finally {
		await h.worker.deactivate()
	}
})

test("a repair stops with the real reason: Orca's list failed, or no repair is needed any more", async () => {
	const old = { id: 'env-old', name: 'host-b', endpoint: 'ws://100.64.0.99:6768', runtimeId: null, managed: false }
	const h = await harness({ cli: fakeOrca([old]), storage: knownAsStorage('host-b') })
	try {
		await h.waitFor(1)
		h.cli.listError = new OrcaCliError('failed', 'orca environment list failed: try again')
		await h.worker.request('tailnet.repair', repairOf('env-old', old.endpoint))
		const failed = peer(await h.waitFor(2), 'host-b')
		assert.match(failed.lastError ?? '', /^Could not read Orca's saved servers, so nothing was removed/)
		assert.deepEqual(h.cli.calls.filter((c) => c.op === 'rm'), [])
	} finally {
		await h.worker.deactivate()
	}

	// The IP pairing stops needing repair (MagicDNS no longer resolves here) while it is queued.
	let resolves = true
	const byIp = { id: 'env-ip', name: 'host-b', endpoint: 'ws://100.64.0.2:6768', runtimeId: null, managed: false }
	const q = await harness({ cli: fakeOrca([byIp]), resolves: () => resolves })
	try {
		assert.equal(peer(await q.waitFor(1), 'host-b').canRepair, true)
		const hold = gate()
		q.cli.listGate = hold.promise
		const lists = q.cli.calls.filter((c) => c.op === 'list').length
		await q.worker.request('tailnet.scan')
		await until(() => q.cli.calls.filter((c) => c.op === 'list').length > lists)
		await q.worker.request('tailnet.repair', repairOf('env-ip', byIp.endpoint))
		resolves = false
		q.cli.listGate = null
		hold.open()
		const done = peer(await q.waitFor(3), 'host-b')
		assert.equal(done.lastError, 'host-b needs no repair any more, so nothing was removed.')
		assert.equal(q.calls.link.length, 0, 'no link was asked for')
		assert.deepEqual(q.cli.calls.filter((c) => c.op === 'rm'), [])
	} finally {
		await q.worker.deactivate()
	}
})

// ---- cancellation, ported from the independent verifier's reproductions -----------------------

/** Plugin storage in which these peers are approved. */
function approvedStorage(...nodes: TailnetNode[]): Record<string, JsonValue> {
	return {
		[STATE_KEY]: {
			version: 1,
			approved: Object.fromEntries(nodes.map((n) => [n.id, { name: n.name, at: 1 }])),
			ignored: {},
			requests: {},
			addresses: {},
			pairings: {},
			knownAs: {}
		}
	}
}

type Answer = { status: number; json: Record<string, unknown> }

/**
 * A link request straight into the worker's beacon handler from Tailscale address `remote`, as
 * if it came over the tailnet. The body goes once the handler starts reading it.
 */
function askForLink(handler: BeaconHandler, remote: string) {
	const listeners = new Map<string, ((chunk?: string) => void)[]>()
	const req = {
		socket: { remoteAddress: remote },
		method: 'POST',
		url: '/v1/pair',
		headers: { host: 'host-a.tail0000.ts.net:6767', accept: 'application/json', 'content-type': 'application/json' },
		setEncoding: () => undefined,
		destroy: () => undefined,
		on(event: string, listener: (chunk?: string) => void) {
			listeners.set(event, [...(listeners.get(event) ?? []), listener])
			return req
		},
		listenerCount: (event: string) => listeners.get(event)?.length ?? 0,
		emit: (event: string, chunk?: string) => {
			for (const listener of listeners.get(event) ?? []) {
				listener(chunk)
			}
		}
	}
	let bodySent = false
	const answer = new Promise<Answer>((resolve) => {
		const res = {
			headersSent: false,
			statusCode: 0,
			writeHead(code: number) {
				res.statusCode = code
				res.headersSent = true
			},
			end(text: string) {
				resolve({ status: res.statusCode, json: JSON.parse(text) as Record<string, unknown> })
			}
		}
		handler(req as unknown as IncomingMessage, res as unknown as ServerResponse)
		void (async () => {
			while (req.listenerCount('data') === 0) {
				if (res.headersSent) {
					return
				}
				await new Promise((r) => setTimeout(r, 2))
			}
			req.emit('data', JSON.stringify({ protocol: BEACON_PROTOCOL, address: 'host-a.tail0000.ts.net' }))
			req.emit('end')
			bodySent = true
		})()
	})
	return { answer, bodySent: () => bodySent }
}

test("a link request queued behind another is judged again when its turn comes; it never runs `orca pair` (finding 3)", async () => {
	const C = node(status, 'host-c')
	const h = await harness({
		settings: { allowedTags: 'tag:orca' },
		storage: approvedStorage(B, C),
		hello: () => ({ kind: 'absent' })
	})
	try {
		await h.waitFor(1)
		const hold = gate()
		h.cli.mintGate = hold.promise
		const fromB = askForLink(h.beacon.handler(), B.ips[0])
		await until(() => h.cli.mintedFor.length === 1)
		const fromC = askForLink(h.beacon.handler(), C.ips[0])
		await until(() => fromC.bodySent())
		await settle()
		// host-c's link waits behind host-b's; host-c is ignored meanwhile.
		await h.worker.request('tailnet.ignore', { peerId: C.id })
		hold.open()
		const [b, c] = await Promise.all([fromB.answer, fromC.answer])
		assert.equal(b.status, 200)
		assert.notEqual(c.status, 200)
		assert.equal(h.cli.mintedFor.length, 1, "host-c's queued `orca pair` never ran")
		assertNoSecrets(h)
	} finally {
		await h.worker.deactivate()
	}
})

test('turning pairing off, or shutting down, while a pairing waits for its link saves nothing (finding 3)', async () => {
	for (const stop of ['turned off', 'shut down'] as const) {
		const hold = gate()
		const h = await harness({
			cleanupWaitMs: 20,
			storage: approvedStorage(B),
			link: async (_ip, address) => {
				await hold.promise
				return { kind: 'ok', link: fakeLink(`ws://${address}:6768`) }
			}
		})
		let active = true
		try {
			await until(() => h.calls.link.length === 1)
			if (stop === 'turned off') {
				await h.setSetting('enabled', false)
			} else {
				await h.worker.deactivate()
				active = false
			}
			hold.open()
			await new Promise((r) => setTimeout(r, 50))
			await settle()
			assert.equal(h.cli.calls.filter((c) => c.op === 'add').length, 0, `${stop}: the late link was not saved`)
			assert.equal(h.beacon.open(), 0, stop)
		} finally {
			if (active) {
				await h.worker.deactivate()
			}
		}
	}
})

test('Ignore while a repair waits for its link removes nothing (finding 3)', async () => {
	const hold = gate()
	let holdLinks = false
	const old = { id: 'env-old', name: 'host-b', endpoint: 'ws://100.64.0.99:6768', runtimeId: null, managed: false }
	const h = await harness({
		cli: fakeOrca([old]),
		storage: knownAsStorage('host-b'),
		link: async (_ip, address) => {
			if (holdLinks) {
				await hold.promise
			}
			return { kind: 'ok', link: fakeLink(`ws://${address}:6768`) }
		}
	})
	try {
		assert.equal(peer(await h.waitFor(1), 'host-b').canRepair, true)
		holdLinks = true
		await h.worker.request('tailnet.repair', repairOf('env-old', old.endpoint))
		await until(() => h.calls.link.length === 1)
		await h.worker.request('tailnet.ignore', { peerId: B.id })
		hold.open()
		const done = await h.waitFor(2)
		assert.deepEqual(h.cli.calls.filter((c) => c.op === 'rm'), [])
		assert.equal(h.cli.calls.filter((c) => c.op === 'add').length, 0)
		assert.equal(peer(done, 'host-b').status, 'ignored')
	} finally {
		await h.worker.deactivate()
	}
})

// ---- the Tailscale CLI: diagnostics and macOS --------------------------------------------------

test('a failed tailscale status shows the binary, how it ended and its output, in the panel state and the log', async () => {
	const { TailscaleError } = await import('./tailscale.ts')
	const diagnostics = {
		binary: '/usr/local/bin/tailscale',
		args: ['status', '--json'],
		exitCode: 1,
		signal: null,
		error: null,
		stderr: 'backend error: something went wrong',
		stdout: ''
	}
	const h = await harness({
		status: new TailscaleError('failed', 'tailscale status failed (exit code 1): backend error: something went wrong.', diagnostics)
	})
	try {
		const snap = await h.waitFor(1)
		assert.equal(snap.tailscale.state, 'error')
		assert.equal(snap.tailscale.message, 'tailscale status failed (exit code 1): backend error: something went wrong.')
		assert.deepEqual(snap.tailscale.diagnostics, diagnostics)
		const logs = JSON.stringify(h.worker.logs)
		assert.ok(
			logs.includes(
				'ran /usr/local/bin/tailscale status --json; exit code 1; stderr: backend error: something went wrong; no stdout'
			),
			logs
		)

		// Once it works again, the diagnostics are gone.
		h.ts.statusValue = status
		await h.worker.request('tailnet.scan')
		const fixed = await h.waitFor(2)
		assert.equal(fixed.tailscale.state, 'running')
		assert.equal(fixed.tailscale.diagnostics, null)
	} finally {
		await h.worker.deactivate()
	}
})

test('on macOS the worker runs the Tailscale CLI as the CLI, with /usr/local/bin and Homebrew on PATH', async () => {
	// Orca started from the Dock: launchd's PATH and none of a shell's variables.
	const h = await harness({ platform: 'darwin', env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', HOME: '/Users/someone' } })
	try {
		const snap = await h.waitFor(1)
		const made = h.tailscaleClients[0]
		assert.ok(made, 'a Tailscale client was made')
		assert.equal(made.env.TAILSCALE_BE_CLI, '1')
		assert.deepEqual(made.env.PATH?.split(':'), ['/usr/bin', '/bin', '/usr/sbin', '/sbin', '/usr/local/bin', '/opt/homebrew/bin'])
		assert.equal(made.env.HOME, '/Users/someone')
		assert.equal(snap.tailscale.cli, made.binary)
		assert.ok(JSON.stringify(h.worker.logs).includes(`using the Tailscale CLI at ${made.binary}`))
	} finally {
		await h.worker.deactivate()
	}
})

test('on macOS, a worker started from the Dock reads tailscale status from the app as its CLI', async () => {
	const ran: { file: string; args: readonly string[]; env: NodeJS.ProcessEnv | undefined }[] = []
	// Like the app's executable: the CLI only when its environment says so; else it starts as the
	// app, prints nothing and exits 0 (what 0.0.1 hit).
	const macApp: CommandRunner = async (file, args, options) => {
		ran.push({ file, args, env: options.env })
		const e = options.env ?? {}
		const cli = e.TAILSCALE_BE_CLI === '1' || ['SHLVL', 'TERM', 'TERM_PROGRAM', 'PS1'].some((k) => e[k])
		const stdout = cli && args[0] === 'status' ? JSON.stringify(fixture('tailscale-status.json')) : ''
		return { ok: true, code: 0, stdout, stderr: '', timedOut: false, notFound: false, errno: null, signal: null }
	}
	const h = await harness({
		platform: 'darwin',
		env: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', HOME: '/Users/someone' },
		settings: { tailscalePath: '/Applications/Tailscale.app' },
		tailscaleRun: macApp
	})
	try {
		const snap = await h.waitFor(1)
		assert.equal(snap.tailscale.state, 'running', snap.tailscale.message)
		assert.equal(snap.tailscale.cli, '/Applications/Tailscale.app/Contents/MacOS/Tailscale')
		assert.equal(ran[0].file, '/Applications/Tailscale.app/Contents/MacOS/Tailscale')
		assert.deepEqual(ran[0].args, ['status', '--json'])
		assert.equal(ran[0].env?.TAILSCALE_BE_CLI, '1')
		assert.equal(peer(snap, 'host-b').status, 'needs-approval')
	} finally {
		await h.worker.deactivate()
	}
})

// ---- 0.0.3: phones and TVs, and what the panel shows while scanning ---------------------------

const PHONES = ['100.64.0.9', '100.64.0.10', '100.64.0.11']

test('phones and TVs are neither probed, listed nor answered unless Include phones and TVs is on', async () => {
	const h = await harness({ realBeacon: true, settings: { autoApprove: true } })
	try {
		const snap = await h.waitFor(1)
		assert.deepEqual(h.calls.hello.filter((ip) => PHONES.includes(ip)), [], 'not probed')
		assert.deepEqual(
			snap.peers.filter((p) => ['phone-a', 'tablet-a', 'tv-a'].includes(p.name)),
			[],
			'not listed'
		)
		// A phone that calls the pairing port is refused like any unknown machine.
		h.ts.whoisValues.set('127.0.0.1', { nodeId: 'nM100000001CNTRL', userId: 1001, tags: [] })
		const answer = await httpJson('127.0.0.1', h.beaconPort(), 'GET', '/v1/hello', undefined, 2000)
		assert.equal(answer.status, 403)
		assert.deepEqual(h.cli.mintedFor, [])
	} finally {
		await h.worker.deactivate()
	}

	const shown = await harness({ settings: { includeMobileNodes: true } })
	try {
		const snap = await shown.waitFor(1)
		assert.deepEqual(shown.calls.hello.filter((ip) => PHONES.includes(ip)).sort(), [...PHONES].sort())
		assert.deepEqual(
			snap.peers
				.filter((p) => ['phone-a', 'tablet-a', 'tv-a'].includes(p.name))
				.map((p) => p.name)
				.sort(),
			['phone-a', 'tablet-a', 'tv-a']
		)
	} finally {
		await shown.worker.deactivate()
	}
})

/** The snapshot the panel last received. */
const lastPost = (h: Harness) => h.worker.posts[h.worker.posts.length - 1].payload as TailnetSnapshot

test('a background scan that posts a change midway leaves the panel on the finished scan, not on Scanning…', async () => {
	let pluginThere = false
	const h = await harness({ intervalMs: 40, hello: () => (pluginThere ? helloOk(false, true) : { kind: 'absent' }) })
	try {
		await h.waitFor(2)
		// host-b's plugin starts answering: the next background scan has news midway.
		h.clock.now += 1_000
		pluginThere = true
		const seen = h.settled.length
		const postsBefore = h.worker.posts.length
		await h.waitFor(seen + 2)
		await settle()
		const shown = lastPost(h)
		assert.equal(peer(shown, 'host-b').pluginVersion, '0.0.1', 'the change reached the panel')
		assert.deepEqual(
			h.worker.posts.slice(postsBefore).map((p) => (p.payload as TailnetSnapshot).scanning),
			h.worker.posts.slice(postsBefore).map(() => false),
			'a background scan never shows as one in progress, not even midway'
		)
		assert.equal(shown.scannedAt, h.clock.now, 'and the panel has the time of the scan that found it')
	} finally {
		await h.worker.deactivate()
	}
})

test('"Last scan" in an open panel is refreshed every few minutes even when nothing changes', async () => {
	const h = await harness({ intervalMs: 40 })
	try {
		await h.waitFor(3)
		await settle()
		const posts = h.worker.posts.length
		const seen = h.settled.length
		await h.waitFor(seen + 3)
		assert.equal(h.worker.posts.length, posts, 'nothing new: nothing posted')

		h.clock.now += 2 * 60 * 1000
		await h.waitFor(h.settled.length + 2)
		await settle()
		assert.ok(h.worker.posts.length > posts, 'two minutes on, the finished scan is posted')
		assert.equal(lastPost(h).scannedAt, h.clock.now)
		assert.equal(lastPost(h).scanning, false)
	} finally {
		await h.worker.deactivate()
	}
})
