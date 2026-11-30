// Probes against real sockets on 127.0.0.1.
import { createServer, type Server } from 'node:http'
import { assert, test } from 'orca/testing'
import { BEACON_APP, fetchHello, probeTcp, requestLink, resolvesTo } from './probe.ts'
import { BEACON_PROTOCOL } from './protocol.ts'

function listen(handler: Parameters<typeof createServer>[0]): Promise<{ server: Server; port: number }> {
	return new Promise((resolve) => {
		const server = createServer(handler)
		server.listen({ host: '127.0.0.1', port: 0 }, () => {
			const address = server.address()
			resolve({ server, port: typeof address === 'object' && address ? address.port : 0 })
		})
	})
}

function close(server: Server): Promise<void> {
	return new Promise((resolve) => {
		server.close(() => resolve())
		server.closeAllConnections?.()
	})
}

async function closedPort(): Promise<number> {
	const { server, port } = await listen(() => undefined)
	await close(server)
	return port
}

test('probeTcp sees an open port with its latency, and a closed one', async () => {
	const { server, port } = await listen((_req, res) => res.end())
	try {
		const open = await probeTcp('127.0.0.1', port, 2000)
		assert.equal(open.open, true)
		assert.ok(open.latencyMs !== null && open.latencyMs >= 0)
	} finally {
		await close(server)
	}
	const closed = await probeTcp('127.0.0.1', await closedPort(), 2000)
	assert.deepEqual(closed, { open: false, latencyMs: null })
})

test('resolvesTo checks the answer against the expected addresses', async () => {
	assert.equal(await resolvesTo('localhost', ['127.0.0.1', '::1'], 2000), true)
	assert.equal(await resolvesTo('localhost', ['100.64.0.2'], 2000), false)
	assert.equal(await resolvesTo('no-such-host.invalid', ['100.64.0.2'], 2000), false)
})

test('fetchHello tells our beacon, a refusal, another protocol and anything else apart', async () => {
	let reply: { status: number; body: unknown } = { status: 200, body: {} }
	const { server, port } = await listen((_req, res) => {
		res.writeHead(reply.status, { 'content-type': 'application/json' })
		res.end(JSON.stringify(reply.body))
	})
	try {
		reply = {
			status: 200,
			body: { app: BEACON_APP, protocol: BEACON_PROTOCOL, version: '0.0.1', runtimeId: 'r-1', approvedYou: true, pairedWithYou: false }
		}
		assert.deepEqual(await fetchHello('127.0.0.1', port, 2000), {
			kind: 'ok',
			hello: { version: '0.0.1', runtimeId: 'r-1', approvedYou: true, pairedWithYou: false }
		})
		reply = { status: 403, body: { status: 'refused' } }
		assert.deepEqual(await fetchHello('127.0.0.1', port, 2000), { kind: 'refused' })
		reply = { status: 200, body: { app: BEACON_APP, protocol: 99, version: '9.0.0' } }
		assert.deepEqual(await fetchHello('127.0.0.1', port, 2000), { kind: 'incompatible', version: '9.0.0' })
		reply = { status: 200, body: { hello: 'world' } }
		assert.deepEqual(await fetchHello('127.0.0.1', port, 2000), { kind: 'absent' })
	} finally {
		await close(server)
	}
	assert.deepEqual(await fetchHello('127.0.0.1', await closedPort(), 2000), { kind: 'absent' })
})

test('fetchHello reads a hello turned away under load as busy, not as a missing plugin', async () => {
	let reply: { status: number; body: unknown } = { status: 200, body: {} }
	const { server, port } = await listen((_req, res) => {
		res.writeHead(reply.status, { 'content-type': 'application/json' })
		res.end(JSON.stringify(reply.body))
	})
	try {
		// Too many requests in flight there.
		reply = { status: 503, body: { app: BEACON_APP, status: 'busy', retryAfterMs: 2000 } }
		assert.deepEqual(await fetchHello('127.0.0.1', port, 2000), { kind: 'busy', retryAfterMs: 2000 })
		// Too many from this machine in a short while.
		reply = { status: 429, body: { app: BEACON_APP, status: 'rate-limited', retryAfterMs: 7000 } }
		assert.deepEqual(await fetchHello('127.0.0.1', port, 2000), { kind: 'busy', retryAfterMs: 7000 })
		// A 503 or 429 that does not say so is still something else.
		reply = { status: 503, body: { error: 'maintenance' } }
		assert.deepEqual(await fetchHello('127.0.0.1', port, 2000), { kind: 'absent' })
		reply = { status: 429, body: 'slow down' }
		assert.deepEqual(await fetchHello('127.0.0.1', port, 2000), { kind: 'absent' })
	} finally {
		await close(server)
	}
})

test('fetchHello gives up on a peer that never answers', async () => {
	const { server, port } = await listen(() => {
		// Never respond.
	})
	try {
		const started = Date.now()
		assert.deepEqual(await fetchHello('127.0.0.1', port, 300), { kind: 'absent' })
		assert.ok(Date.now() - started < 5000)
	} finally {
		await close(server)
	}
})

test('requestLink sends the address and maps each answer', async () => {
	let reply: { status: number; body: unknown } = { status: 200, body: {} }
	let lastBody = ''
	const { server, port } = await listen((req, res) => {
		let body = ''
		req.setEncoding('utf8')
		req.on('data', (chunk) => {
			body += String(chunk)
		})
		req.on('end', () => {
			lastBody = body
			res.writeHead(reply.status, { 'content-type': 'application/json' })
			res.end(JSON.stringify(reply.body))
		})
	})
	try {
		reply = { status: 200, body: { status: 'ok', pairingUrl: 'orca://pair?code=abc' } }
		assert.deepEqual(await requestLink('127.0.0.1', port, 'host-a.tail0000.ts.net', 2000), {
			kind: 'ok',
			link: 'orca://pair?code=abc'
		})
		assert.deepEqual(JSON.parse(lastBody), { protocol: BEACON_PROTOCOL, address: 'host-a.tail0000.ts.net' })
		reply = { status: 403, body: { status: 'pending-approval' } }
		assert.deepEqual(await requestLink('127.0.0.1', port, 'x', 2000), { kind: 'pending' })
		reply = { status: 403, body: { status: 'refused' } }
		assert.equal((await requestLink('127.0.0.1', port, 'x', 2000)).kind, 'refused')
		reply = { status: 429, body: { app: BEACON_APP, status: 'rate-limited', retryAfterMs: 2500 } }
		assert.deepEqual(await requestLink('127.0.0.1', port, 'x', 2000), { kind: 'rate-limited', retryAfterMs: 2500 })
		reply = { status: 503, body: { app: BEACON_APP, status: 'busy', retryAfterMs: 2000 } }
		assert.deepEqual(await requestLink('127.0.0.1', port, 'x', 2000), { kind: 'busy', retryAfterMs: 2000 })
		// A wait the peer does not name, or names badly, is unknown; an absurd one is capped.
		reply = { status: 429, body: { status: 'rate-limited', retryAfterMs: 'soon' } }
		assert.deepEqual(await requestLink('127.0.0.1', port, 'x', 2000), { kind: 'rate-limited', retryAfterMs: null })
		reply = { status: 429, body: { status: 'rate-limited', retryAfterMs: -5 } }
		assert.deepEqual(await requestLink('127.0.0.1', port, 'x', 2000), { kind: 'rate-limited', retryAfterMs: null })
		reply = { status: 429, body: { status: 'rate-limited', retryAfterMs: 1e15 } }
		assert.deepEqual(await requestLink('127.0.0.1', port, 'x', 2000), {
			kind: 'rate-limited',
			retryAfterMs: 2 * 60 * 60 * 1000
		})
		reply = { status: 503, body: { status: 'unavailable', reason: 'no listener' } }
		assert.deepEqual(await requestLink('127.0.0.1', port, 'x', 2000), { kind: 'unavailable', reason: 'no listener' })
		reply = { status: 500, body: 'oops' }
		assert.equal((await requestLink('127.0.0.1', port, 'x', 2000)).kind, 'error')
	} finally {
		await close(server)
	}
})

test('drops oversized answers', async () => {
	const { server, port } = await listen((_req, res) => {
		res.writeHead(200, { 'content-type': 'application/json' })
		res.end(JSON.stringify({ app: BEACON_APP, padding: 'x'.repeat(64 * 1024) }))
	})
	try {
		assert.deepEqual(await fetchHello('127.0.0.1', port, 2000), { kind: 'absent' })
	} finally {
		await close(server)
	}
})
