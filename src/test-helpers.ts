// Shared by the *.test.ts files: fixtures, fake access links, and fake Tailscale and Orca CLIs.
// Orca never loads this file; only tests import it.
import { readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import type { OrcaCli, OrcaEnvironment } from './orca-cli.ts'
import { OrcaCliError, parseEnvironments } from './orca-cli.ts'
import { parseStatus, type TailnetNode, type TailnetStatus, type TailscaleClient, type WhoIs } from './tailscale.ts'

function pluginRoot(): string {
	const fromEnv = process.env.ORCA_PLUGIN_TEST_ROOT
	if (fromEnv) {
		return fromEnv
	}
	return resolve(fileURLToPath(import.meta.url), '..', '..')
}

export function fixture(name: string): unknown {
	return JSON.parse(readFileSync(join(pluginRoot(), 'test', 'fixtures', name), 'utf8'))
}

export function fixtureStatus(): TailnetStatus {
	return parseStatus(fixture('tailscale-status.json'))
}

export function fixtureEnvironments(): OrcaEnvironment[] {
	const json = fixture('orca-environment-list.json') as { result: Record<string, unknown> }
	return parseEnvironments(json.result)
}

export function node(status: TailnetStatus, name: string): TailnetNode {
	const found = status.peers.find((p) => p.name === name) ?? (status.self?.name === name ? status.self : undefined)
	if (!found) {
		throw new Error(`no node ${name} in the fixture`)
	}
	return found
}

/** A fake token that tests search for in logs, posts and storage to prove it never leaks. */
export const FAKE_TOKEN = 'FAKE-TOKEN-never-log-me-0123456789'

/** An access link shaped like Orca's (orca://pair?code=<base64url JSON>) with a fake token. */
export function fakeLink(endpoint: string, extra: Record<string, unknown> = {}, token = FAKE_TOKEN): string {
	const offer = {
		v: 2,
		endpoint,
		deviceToken: token,
		publicKeyB64: 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
		pairedDeviceId: 'device-test',
		scope: 'runtime',
		...extra
	}
	const code = Buffer.from(JSON.stringify(offer), 'utf8')
		.toString('base64')
		.replace(/\+/g, '-')
		.replace(/\//g, '_')
		.replace(/=+$/, '')
	return `orca://pair?code=${code}`
}

export type FakeTailscale = TailscaleClient & {
	statusValue: TailnetStatus | Error
	whoisValues: Map<string, WhoIs | null>
	statusCalls: number
	whoisCalls: number
	/** While set, status() and whois() wait on it: tests hold a call in flight. */
	statusGate: Promise<void> | null
	whoisGate: Promise<void> | null
}

export function fakeTailscale(status: TailnetStatus | Error): FakeTailscale {
	const fake: FakeTailscale = {
		statusValue: status,
		whoisValues: new Map(),
		statusCalls: 0,
		whoisCalls: 0,
		statusGate: null,
		whoisGate: null,
		async status() {
			fake.statusCalls += 1
			if (fake.statusGate) {
				await fake.statusGate
			}
			if (fake.statusValue instanceof Error) {
				throw fake.statusValue
			}
			return fake.statusValue
		},
		async whois(ip) {
			fake.whoisCalls += 1
			if (fake.whoisGate) {
				await fake.whoisGate
			}
			if (fake.whoisValues.has(ip)) {
				return fake.whoisValues.get(ip) ?? null
			}
			const st = fake.statusValue instanceof Error ? null : fake.statusValue
			const owner = st?.peers.find((p) => p.ips.includes(ip))
			return owner ? { nodeId: owner.id, userId: owner.userId, tags: owner.tags } : null
		}
	}
	return fake
}

export type FakeOrcaCall = { op: 'list' | 'mint' | 'add' | 'rm' | 'status'; args: string[] }

export type FakeOrca = OrcaCli & {
	environments: OrcaEnvironment[]
	calls: FakeOrcaCall[]
	/** Links handed to `addEnvironment`, kept apart from `calls` so leak checks can search the rest. */
	addedLinks: string[]
	addError: OrcaCliError | null
	/** One error per add call, used before `addError`. */
	addErrors: OrcaCliError[]
	listError: OrcaCliError | null
	/** While set, listEnvironments() waits on it. */
	listGate: Promise<void> | null
	/** While set, mintLink() waits on it once it has started. */
	mintGate: Promise<void> | null
	/** Every mintLink() that started, by address. */
	mintedFor: string[]
}

let nextId = 1

export function fakeOrca(environments: OrcaEnvironment[] = []): FakeOrca {
	const fake: FakeOrca = {
		binary: 'orca-test',
		environments: [...environments],
		calls: [],
		addedLinks: [],
		addError: null,
		addErrors: [],
		listError: null,
		listGate: null,
		mintGate: null,
		mintedFor: [],
		async status() {
			fake.calls.push({ op: 'status', args: [] })
			return { runtimeId: 'runtime-a' }
		},
		async listEnvironments() {
			fake.calls.push({ op: 'list', args: [] })
			if (fake.listGate) {
				await fake.listGate
			}
			if (fake.listError) {
				throw fake.listError
			}
			return [...fake.environments]
		},
		async mintLink(address) {
			fake.calls.push({ op: 'mint', args: [address] })
			fake.mintedFor.push(address)
			if (fake.mintGate) {
				await fake.mintGate
			}
			return fakeLink(`ws://${address.includes(':') ? `[${address}]` : address}:6768`)
		},
		async addEnvironment(name, link) {
			fake.calls.push({ op: 'add', args: [name] })
			fake.addedLinks.push(link)
			const queued = fake.addErrors.shift()
			if (queued) {
				throw queued
			}
			if (fake.addError) {
				const error = fake.addError
				throw error
			}
			if (fake.environments.some((e) => e.name.toLowerCase() === name.toLowerCase())) {
				throw new OrcaCliError('name-taken', `A server named "${name}" already exists.`)
			}
			const json = JSON.parse(
				Buffer.from(
					(new URL(link).searchParams.get('code') ?? '').replace(/-/g, '+').replace(/_/g, '/'),
					'base64'
				).toString('utf8')
			) as { endpoint: string }
			const env: OrcaEnvironment = {
				id: `env-${nextId++}`,
				name,
				endpoint: json.endpoint,
				runtimeId: null,
				managed: false
			}
			fake.environments.push(env)
			return { id: env.id, name: env.name }
		},
		async removeEnvironment(id) {
			fake.calls.push({ op: 'rm', args: [id] })
			fake.environments = fake.environments.filter((e) => e.id !== id)
		}
	}
	return fake
}

/** A promise a test opens when it chooses. */
export function gate(): { promise: Promise<void>; open: () => void } {
	let open!: () => void
	const promise = new Promise<void>((r) => {
		open = r
	})
	return { promise, open }
}

/** Wait (in small real-time steps) until `check` holds; fails after `timeoutMs`. */
export async function until(check: () => boolean, timeoutMs = 3000): Promise<void> {
	const started = Date.now()
	while (!check()) {
		if (Date.now() - started > timeoutMs) {
			throw new Error('condition not reached in time')
		}
		await new Promise((r) => setTimeout(r, 5))
	}
}

export function deferred<T>(): { promise: Promise<T>; resolve: (value: T) => void } {
	let resolveFn!: (value: T) => void
	const promise = new Promise<T>((r) => {
		resolveFn = r
	})
	return { promise, resolve: resolveFn }
}

/** Let queued background work run. */
export async function settle(rounds = 10): Promise<void> {
	for (let i = 0; i < rounds; i++) {
		await new Promise((r) => setImmediate(() => r(undefined)))
	}
}
