// The beacon over real HTTP on 127.0.0.1, with identity faked (tests cannot dial from a
// Tailscale address).
import { createServer, request, type Server } from 'node:http'
import { assert, test } from 'orca/testing'
import {
	BUSY_RETRY_MS,
	createBeaconHandler,
	hostHeaderName,
	MAX_IN_FLIGHT,
	MINT_MAX_PER_HOUR,
	MINT_MIN_INTERVAL_MS,
	SOURCE_MAX_PER_WINDOW,
	SOURCE_WINDOW_MS,
	startBeacon,
	type BeaconCaller,
	type BeaconDeps
} from './beacon.ts'
import { BEACON_APP, fetchHello, httpJson } from './probe.ts'
import { BEACON_PROTOCOL, PLUGIN_VERSION } from './protocol.ts'
import { FAKE_TOKEN, fakeLink, fixtureStatus, node } from './test-helpers.ts'

const status = fixtureStatus()
const OWN = ['host-a.tail0000.ts.net', '100.64.0.1', 'fd7a:115c:a1e0::1']

type Harness = {
	port: number
	server: Server
	/** The caller as the current policy sees it; tests replace it to change policy mid-request. */
	caller: BeaconCaller | null
	active: boolean
	minted: string[]
	requests: string[]
	served: string[]
	logs: string[]
	clock: { now: number }
	mintError: Error | null
	identifyCalls: number
	/** Awaited inside identify / mint, so a test can hold a request at that point. */
	identifyGate: Promise<void> | null
	mintGate: Promise<void> | null
	onIdentify: (() => void) | null
	onMint: (() => void) | null
}

async function harness(overrides: Partial<BeaconDeps> = {}): Promise<Harness> {
	const h = {
		caller: {
			node: node(status, 'host-b'),
			trusted: true,
			approved: false,
			ignored: false,
			pairedWithYou: false
		},
		active: true,
		minted: [] as string[],
		requests: [] as string[],
		served: [] as string[],
		logs: [] as string[],
		clock: { now: 1_795_000_000_000 },
		mintError: null as Error | null,
		identifyCalls: 0,
		identifyGate: null,
		mintGate: null,
		onIdentify: null,
		onMint: null
	} as Harness
	const handler = createBeaconHandler({
		identify: async () => {
			h.identifyCalls += 1
			const seen = h.caller
			h.onIdentify?.()
			if (h.identifyGate) {
				await h.identifyGate
			}
			return seen
		},
		recheck: () => h.caller,
		isActive: () => h.active,
		ownAddresses: () => OWN,
		mintLink: async (address) => {
			h.minted.push(address)
			h.onMint?.()
			if (h.mintGate) {
				await h.mintGate
			}
			if (h.mintError) {
				throw h.mintError
			}
			return fakeLink(`ws://${address}:6768`)
		},
		onPairRequest: (c) => h.requests.push(c.node.name),
		onLinkServed: (c) => h.served.push(c.node.name),
		runtimeId: () => 'runtime-a',
		log: (m) => h.logs.push(m),
		now: () => h.clock.now,
		allowNonTailnetSources: true,
		...overrides
	})
	await new Promise<void>((resolve) => {
		h.server = createServer(handler)
		h.server.listen({ host: '127.0.0.1', port: 0 }, () => resolve())
	})
	const address = h.server.address()
	h.port = typeof address === 'object' && address ? address.port : 0
	return h
}

function close(h: Harness): Promise<void> {
	return new Promise((resolve) => {
		h.server.close(() => resolve())
		h.server.closeAllConnections?.()
	})
}

const pairBody = (address = 'host-a.tail0000.ts.net') => ({ protocol: BEACON_PROTOCOL, address })

/** A request with exactly the headers a test chooses, such as a browser's. */
function rawRequest(
	port: number,
	method: 'GET' | 'POST',
	path: string,
	headers: Record<string, string>,
	body?: string
): Promise<number> {
	return new Promise((resolve) => {
		const req = request({ host: '127.0.0.1', port, path, method, agent: false, headers })
		req.on('response', (res) => {
			res.resume()
			resolve(res.statusCode ?? 0)
		})
		req.on('error', () => resolve(0))
		if (body !== undefined) {
			req.write(body)
		}
		req.end()
	})
}

test('reads the host out of a Host header', () => {
	assert.equal(hostHeaderName('host-a.tail0000.ts.net:6767'), 'host-a.tail0000.ts.net')
	assert.equal(hostHeaderName('100.64.0.1:6767'), '100.64.0.1')
	assert.equal(hostHeaderName('[fd7a:115c:a1e0::1]:6767'), 'fd7a:115c:a1e0::1')
	assert.equal(hostHeaderName('HOST-A.tail0000.ts.net.'), 'host-a.tail0000.ts.net')
	assert.equal(hostHeaderName('[broken'), '')
})

test('refuses browsers and other host names, even from an approved peer (DNS rebinding)', async () => {
	const h = await harness()
	try {
		h.caller = { ...(h.caller as BeaconCaller), approved: true }
		const json = { 'content-type': 'application/json' }
		const body = JSON.stringify(pairBody())
		assert.equal(
			await rawRequest(h.port, 'POST', '/v1/pair', { ...json, host: 'attacker.example:6767' }, body),
			403,
			'a rebound name in Host'
		)
		assert.equal(
			await rawRequest(h.port, 'POST', '/v1/pair', { ...json, host: `127.0.0.1:${h.port}`, origin: 'http://attacker.example' }, body),
			403,
			'an Origin header'
		)
		assert.equal(
			await rawRequest(h.port, 'GET', '/v1/hello', { host: `127.0.0.1:${h.port}`, 'sec-fetch-mode': 'cors' }),
			403,
			'fetch metadata'
		)
		assert.equal(
			await rawRequest(h.port, 'POST', '/v1/pair', { host: `127.0.0.1:${h.port}`, 'content-type': 'text/plain' }, body),
			415,
			'a simple (no preflight) browser body type'
		)
		assert.deepEqual(h.minted, [])
		assert.equal(h.identifyCalls, 1, 'only the text/plain request got as far as identifying the caller')
		assert.equal(
			await rawRequest(h.port, 'POST', '/v1/pair', { ...json, host: `127.0.0.1:${h.port}` }, body),
			200,
			'our own client passes'
		)
	} finally {
		await close(h)
	}
})

test('refuses callers that do not come from a Tailscale address', async () => {
	const h = await harness({ allowNonTailnetSources: false })
	try {
		const answer = await httpJson('127.0.0.1', h.port, 'GET', '/v1/hello', undefined, 2000)
		assert.equal(answer.status, 403)
		assert.equal(h.identifyCalls, 0)
	} finally {
		await close(h)
	}
})

test('refuses unknown, untrusted and ignored callers, and logs each once', async () => {
	const h = await harness()
	try {
		h.caller = null
		assert.equal((await httpJson('127.0.0.1', h.port, 'GET', '/v1/hello', undefined, 2000)).status, 403)
		h.caller = { node: node(status, 'host-d'), trusted: false, approved: false, ignored: false, pairedWithYou: null }
		assert.equal((await httpJson('127.0.0.1', h.port, 'POST', '/v1/pair', pairBody(), 2000)).status, 403)
		assert.equal((await httpJson('127.0.0.1', h.port, 'POST', '/v1/pair', pairBody(), 2000)).status, 403)
		h.caller = { node: node(status, 'host-b'), trusted: true, approved: true, ignored: true, pairedWithYou: null }
		const ignored = await httpJson('127.0.0.1', h.port, 'POST', '/v1/pair', pairBody(), 2000)
		assert.equal(ignored.status, 403)
		assert.deepEqual('json' in ignored ? ignored.json : null, { status: 'refused' })
		assert.deepEqual(h.minted, [])
		assert.equal(h.logs.filter((l) => l.includes('host-d')).length, 1)
	} finally {
		await close(h)
	}
})

test('hello tells a trusted caller who answers, without secrets', async () => {
	const h = await harness()
	try {
		const answer = await httpJson('127.0.0.1', h.port, 'GET', '/v1/hello', undefined, 2000)
		assert.equal(answer.status, 200)
		assert.deepEqual('json' in answer ? answer.json : null, {
			app: BEACON_APP,
			protocol: BEACON_PROTOCOL,
			version: PLUGIN_VERSION,
			runtimeId: 'runtime-a',
			approvedYou: false,
			pairedWithYou: false
		})
	} finally {
		await close(h)
	}
})

test('an unapproved caller is recorded as a request and gets no link', async () => {
	const h = await harness()
	try {
		const answer = await httpJson('127.0.0.1', h.port, 'POST', '/v1/pair', pairBody(), 2000)
		assert.equal(answer.status, 403)
		assert.deepEqual('json' in answer ? answer.json : null, { status: 'pending-approval' })
		assert.deepEqual(h.requests, ['host-b'])
		assert.deepEqual(h.minted, [])
	} finally {
		await close(h)
	}
})

test('an approved caller gets a link for the address it asked for, rate-limited', async () => {
	const h = await harness()
	try {
		h.caller = { ...(h.caller as BeaconCaller), approved: true }
		const answer = await httpJson('127.0.0.1', h.port, 'POST', '/v1/pair', pairBody(), 2000)
		assert.equal(answer.status, 200)
		const body = ('json' in answer ? answer.json : {}) as { status: string; pairingUrl: string }
		assert.equal(body.status, 'ok')
		assert.ok(body.pairingUrl.startsWith('orca://pair?code='))
		assert.deepEqual(h.minted, ['host-a.tail0000.ts.net'])
		assert.deepEqual(h.served, ['host-b'])

		// One link per peer every few seconds, and the answer says how long to wait.
		const again = await httpJson('127.0.0.1', h.port, 'POST', '/v1/pair', pairBody('100.64.0.1'), 2000)
		assert.equal(again.status, 429)
		assert.deepEqual('json' in again ? again.json : null, {
			app: BEACON_APP,
			status: 'rate-limited',
			retryAfterMs: MINT_MIN_INTERVAL_MS
		})
		h.clock.now += 2_000
		const sooner = await httpJson('127.0.0.1', h.port, 'POST', '/v1/pair', pairBody('100.64.0.1'), 2000)
		assert.equal(('json' in sooner ? (sooner.json as { retryAfterMs: number }) : null)?.retryAfterMs, MINT_MIN_INTERVAL_MS - 2_000)
		h.clock.now += MINT_MIN_INTERVAL_MS - 2_000
		const later = await httpJson('127.0.0.1', h.port, 'POST', '/v1/pair', pairBody('100.64.0.1'), 2000)
		assert.equal(later.status, 200, 'allowed as soon as the wait it named is over')
		assert.deepEqual(h.minted, ['host-a.tail0000.ts.net', '100.64.0.1'])
		assert.ok(!h.logs.join('\n').includes(FAKE_TOKEN))
	} finally {
		await close(h)
	}
})

test('refuses addresses that are not this machine, bad protocol, bad JSON and big bodies', async () => {
	const h = await harness()
	try {
		h.caller = { ...(h.caller as BeaconCaller), approved: true }
		assert.equal((await httpJson('127.0.0.1', h.port, 'POST', '/v1/pair', pairBody('100.64.0.9'), 2000)).status, 400)
		assert.equal((await httpJson('127.0.0.1', h.port, 'POST', '/v1/pair', pairBody('evil.example.com'), 2000)).status, 400)
		assert.equal(
			(await httpJson('127.0.0.1', h.port, 'POST', '/v1/pair', { protocol: 99, address: OWN[0] }, 2000)).status,
			400
		)
		assert.equal((await httpJson('127.0.0.1', h.port, 'POST', '/v1/pair', 'not json', 2000)).status, 400)
		const big = await httpJson('127.0.0.1', h.port, 'POST', '/v1/pair', { pad: 'x'.repeat(10_000) }, 2000)
		assert.ok(big.status === 413 || big.status === 0)
		assert.equal((await httpJson('127.0.0.1', h.port, 'GET', '/v1/other', undefined, 2000)).status, 404)
		assert.deepEqual(h.minted, [])
	} finally {
		await close(h)
	}
})

test('a failed mint answers 503 with a redacted reason', async () => {
	const h = await harness()
	try {
		h.caller = { ...(h.caller as BeaconCaller), approved: true }
		h.mintError = new Error(`orca pair failed near ${fakeLink('ws://x:1')}`)
		const answer = await httpJson('127.0.0.1', h.port, 'POST', '/v1/pair', pairBody(), 2000)
		assert.equal(answer.status, 503)
		const text = JSON.stringify('json' in answer ? answer.json : null)
		assert.ok(text.includes('unavailable'))
		assert.ok(!text.includes(FAKE_TOKEN))
		assert.ok(!h.logs.join('\n').includes(FAKE_TOKEN))
	} finally {
		await close(h)
	}
})

/** A POST whose body the test sends later, to change policy between the headers and the body. */
function stagedPost(port: number, body: string): { sendBody: () => void; status: Promise<number>; text: Promise<string> } {
	let resolveText!: (text: string) => void
	const text = new Promise<string>((r) => {
		resolveText = r
	})
	let sendBody!: () => void
	const status = new Promise<number>((resolve) => {
		const req = request({
			host: '127.0.0.1',
			port,
			path: '/v1/pair',
			method: 'POST',
			agent: false,
			headers: { host: `127.0.0.1:${port}`, 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) }
		})
		req.on('response', (res) => {
			let data = ''
			res.setEncoding('utf8')
			res.on('data', (chunk) => {
				data += String(chunk)
			})
			res.on('end', () => resolveText(data))
			resolve(res.statusCode ?? 0)
		})
		req.on('error', () => {
			resolveText('')
			resolve(0)
		})
		req.flushHeaders()
		sendBody = () => req.end(body)
	})
	return { sendBody: () => sendBody(), status, text }
}

function gate(): { promise: Promise<void>; open: () => void } {
	let open!: () => void
	const promise = new Promise<void>((r) => {
		open = r
	})
	return { promise, open }
}

test('turned off: refuses at once, before identifying anyone (finding 3)', async () => {
	const h = await harness()
	try {
		h.active = false
		const answer = await httpJson('127.0.0.1', h.port, 'GET', '/v1/hello', undefined, 2000)
		assert.equal(answer.status, 503)
		assert.equal(h.identifyCalls, 0)
	} finally {
		await close(h)
	}
})

test('Ignore between the headers and the body wins over the approval seen first (finding 3)', async () => {
	const h = await harness()
	try {
		h.caller = { ...(h.caller as BeaconCaller), approved: true }
		const identified = new Promise<void>((r) => {
			h.onIdentify = r
		})
		const post = stagedPost(h.port, JSON.stringify(pairBody()))
		await identified
		h.caller = { ...(h.caller as BeaconCaller), approved: false, ignored: true }
		post.sendBody()
		assert.equal(await post.status, 403)
		assert.ok(!(await post.text).includes('orca://pair'))
		assert.deepEqual(h.minted, [])
	} finally {
		await close(h)
	}
})

test('pairing turned off between the headers and the body: no link (finding 3)', async () => {
	const h = await harness()
	try {
		h.caller = { ...(h.caller as BeaconCaller), approved: true }
		const identified = new Promise<void>((r) => {
			h.onIdentify = r
		})
		const post = stagedPost(h.port, JSON.stringify(pairBody()))
		await identified
		h.active = false
		post.sendBody()
		assert.equal(await post.status, 403)
		assert.deepEqual(h.minted, [])
	} finally {
		await close(h)
	}
})

test('a link made for a caller who lost approval meanwhile is never delivered (finding 3)', async () => {
	const h = await harness()
	try {
		h.caller = { ...(h.caller as BeaconCaller), approved: true }
		const hold = gate()
		h.mintGate = hold.promise
		const minting = new Promise<void>((r) => {
			h.onMint = r
		})
		const post = stagedPost(h.port, JSON.stringify(pairBody()))
		post.sendBody()
		await minting
		h.caller = { ...(h.caller as BeaconCaller), ignored: true, approved: false }
		hold.open()
		assert.equal(await post.status, 403)
		const text = await post.text
		assert.ok(!text.includes(FAKE_TOKEN) && !text.includes('orca://pair'), 'the link was dropped')
		assert.deepEqual(h.served, [])
	} finally {
		await close(h)
	}
})

test('limits requests per source before identifying them (finding 6)', async () => {
	const h = await harness()
	try {
		const answers = await Promise.all(
			Array.from({ length: 15 }, () => httpJson('127.0.0.1', h.port, 'GET', '/v1/hello', undefined, 2000))
		)
		const limited = answers.filter((a) => a.status === 429)
		assert.equal(limited.length, 15 - SOURCE_MAX_PER_WINDOW)
		assert.deepEqual('json' in limited[0] ? limited[0].json : null, {
			app: BEACON_APP,
			status: 'rate-limited',
			retryAfterMs: SOURCE_WINDOW_MS
		})
		assert.equal(h.identifyCalls, SOURCE_MAX_PER_WINDOW, 'the excess never reached identification')
		h.clock.now += SOURCE_WINDOW_MS
		assert.equal((await httpJson('127.0.0.1', h.port, 'GET', '/v1/hello', undefined, 2000)).status, 200)
	} finally {
		await close(h)
	}
})

test('a peer at the hourly cap is told when it may ask again', async () => {
	const h = await harness()
	try {
		h.caller = { ...(h.caller as BeaconCaller), approved: true }
		const first = h.clock.now
		for (let i = 0; i < MINT_MAX_PER_HOUR; i++) {
			assert.equal((await httpJson('127.0.0.1', h.port, 'POST', '/v1/pair', pairBody(), 2000)).status, 200)
			h.clock.now += MINT_MIN_INTERVAL_MS
		}
		const capped = await httpJson('127.0.0.1', h.port, 'POST', '/v1/pair', pairBody(), 2000)
		assert.equal(capped.status, 429)
		assert.equal(
			('json' in capped ? (capped.json as { retryAfterMs: number }) : null)?.retryAfterMs,
			first + 60 * 60 * 1000 - h.clock.now,
			'until the oldest link of the hour ages out'
		)
		assert.equal(h.minted.length, MINT_MAX_PER_HOUR)
	} finally {
		await close(h)
	}
})

test('caps identifications in flight and rejects the excess at once (finding 6)', async () => {
	const h = await harness()
	try {
		const hold = gate()
		h.identifyGate = hold.promise
		const pending = Array.from({ length: MAX_IN_FLIGHT }, () =>
			httpJson('127.0.0.1', h.port, 'GET', '/v1/hello', undefined, 5000)
		)
		while (h.identifyCalls < MAX_IN_FLIGHT) {
			await new Promise((r) => setTimeout(r, 5))
		}
		const extra = await httpJson('127.0.0.1', h.port, 'GET', '/v1/hello', undefined, 2000)
		assert.equal(extra.status, 503, 'busy: rejected without waiting')
		assert.deepEqual('json' in extra ? extra.json : null, { app: BEACON_APP, status: 'busy', retryAfterMs: BUSY_RETRY_MS })
		// The asking peer reads that as busy, not as Tailnet Pair missing.
		assert.deepEqual(await fetchHello('127.0.0.1', h.port, 2000), { kind: 'busy', retryAfterMs: BUSY_RETRY_MS })
		assert.equal(h.identifyCalls, MAX_IN_FLIGHT)
		hold.open()
		const settled = await Promise.all(pending)
		assert.ok(settled.every((a) => a.status === 200))
	} finally {
		await close(h)
	}
})

test('startBeacon listens on the given address and reports a taken port', async () => {
	const handler = createBeaconHandler({
		identify: async () => null,
		recheck: () => null,
		isActive: () => true,
		ownAddresses: () => [],
		mintLink: async () => '',
		onPairRequest: () => undefined,
		onLinkServed: () => undefined,
		runtimeId: () => null,
		log: () => undefined,
		now: () => 0
	})
	const occupant = await harness()
	const port = occupant.port
	const taken = await startBeacon(handler, ['127.0.0.1'], port)
	await close(occupant)
	assert.deepEqual(taken.addresses, [])
	assert.match(taken.errors[0], /already in use/)
	await taken.close()

	const free = await startBeacon(handler, ['127.0.0.1'], port)
	try {
		assert.deepEqual(free.addresses, ['127.0.0.1'])
		const answer = await httpJson('127.0.0.1', port, 'GET', '/v1/hello', undefined, 2000)
		assert.equal(answer.status, 403, 'a loopback caller is not a Tailscale address')
	} finally {
		await free.close()
	}
})
