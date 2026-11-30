import { assert, test } from 'orca/testing'
import type { CommandOptions, CommandResult } from './exec.ts'
import { createOrcaCli, OrcaCliError, parseEnvironments, resolveOrcaBinary, scrubEnv } from './orca-cli.ts'
import { FAKE_TOKEN, fakeLink, fixture } from './test-helpers.ts'

type Call = { file: string; args: readonly string[]; options: CommandOptions }

function runner(respond: (args: readonly string[]) => Partial<CommandResult>) {
	const calls: Call[] = []
	const run = async (file: string, args: readonly string[], options: CommandOptions): Promise<CommandResult> => {
		calls.push({ file, args, options })
		return { ok: true, code: 0, stdout: '', stderr: '', timedOut: false, notFound: false, ...respond(args) }
	}
	return { run, calls }
}

const json = (value: unknown) => JSON.stringify(value, null, 2)

test('lists environments with their preferred endpoint and flags managed ones', () => {
	const result = (fixture('orca-environment-list.json') as { result: Record<string, unknown> }).result
	const envs = parseEnvironments(result)
	assert.equal(envs.length, 3)
	assert.deepEqual(envs[0], {
		id: '11111111-1111-4111-8111-111111111111',
		name: 'host-b',
		endpoint: 'ws://100.64.0.99:6768',
		runtimeId: 'runtime-b',
		managed: false
	})
	assert.equal(envs[2].managed, true)
})

test('mints a link on this machine only, with routing variables removed', async () => {
	const link = fakeLink('ws://host-a.tail0000.ts.net:6768')
	const { run, calls } = runner(() => ({ stdout: json({ ok: true, result: { available: true, pairingUrl: link } }) }))
	const cli = createOrcaCli('orca', run, {
		PATH: '/bin',
		ORCA_ENVIRONMENT: 'some-server',
		ORCA_PAIRING_CODE: 'orca://pair?code=x',
		ORCA_TERMINAL_HANDLE: 'term-1',
		ORCA_USER_DATA_PATH: '/profile'
	})
	assert.equal(await cli.mintLink('host-a.tail0000.ts.net'), link)
	assert.deepEqual(calls[0].args, ['pair', '--environment', 'local', '--address', 'host-a.tail0000.ts.net', '--json'])
	assert.deepEqual(calls[0].options.env, { PATH: '/bin', ORCA_USER_DATA_PATH: '/profile' })
})

test('reports unavailable pairing and failures without echoing secrets', async () => {
	const unavailable = createOrcaCli(
		'orca',
		runner(() => ({
			ok: false,
			code: 1,
			stdout: json({ ok: true, result: { available: false, reason: 'device_registry_unavailable', guidance: 'Retry.' } })
		})).run,
		{}
	)
	await assert.rejects(unavailable.mintLink('100.64.0.1'), (e) => e instanceof OrcaCliError && e.kind === 'unavailable')

	const leaky = createOrcaCli(
		'orca',
		runner(() => ({ ok: false, code: 1, stdout: json({ ok: false, error: { code: 'x', message: `bad ${fakeLink('ws://h:1')}` } }) })).run,
		{}
	)
	await assert.rejects(leaky.mintLink('100.64.0.1'), (e) => e instanceof OrcaCliError && !e.message.includes(FAKE_TOKEN))

	const missing = createOrcaCli('orca', runner(() => ({ ok: false, code: null, notFound: true })).run, {})
	await assert.rejects(missing.listEnvironments(), (e) => e instanceof OrcaCliError && e.kind === 'missing')
})

test('adds an environment and maps Orca refusals to kinds', async () => {
	const link = fakeLink('ws://host-b.tail0000.ts.net:6768')
	const ok = runner(() => ({ stdout: json({ ok: true, result: { environment: { id: 'env-1', name: 'host-b', endpoints: [] } } }) }))
	assert.deepEqual(await createOrcaCli('orca', ok.run, {}).addEnvironment('host-b', link), { id: 'env-1', name: 'host-b' })
	assert.deepEqual(ok.calls[0].args, ['environment', 'add', '--name', 'host-b', '--pairing-code', link, '--json'])

	const refusal = (message: string, code = 'invalid_argument') =>
		createOrcaCli('orca', runner(() => ({ ok: false, code: 1, stdout: json({ ok: false, error: { code, message } }) })).run, {})
	await assert.rejects(
		refusal(
			'This server is already paired as "build box". To update its connection, add it again under Settings > Remote Orca Servers.'
		).addEnvironment('host-b', link),
		(e) => e instanceof OrcaCliError && e.kind === 'already-paired' && e.existingName === 'build box'
	)
	await assert.rejects(
		refusal('A server named "host-b" already exists.').addEnvironment('host-b', link),
		(e) => e instanceof OrcaCliError && e.kind === 'name-taken'
	)
	await assert.rejects(
		refusal('The host refused this pairing code.', 'unauthorized').addEnvironment('host-b', link),
		(e) => e instanceof OrcaCliError && e.kind === 'refused'
	)
})

test('removes by id and reads the runtime id', async () => {
	const { run, calls } = runner((args) =>
		args[0] === 'status'
			? { stdout: json({ ok: true, result: { runtime: { runtimeId: 'runtime-a' } } }) }
			: { stdout: json({ ok: true, result: { removed: { id: 'env-1' } } }) }
	)
	const cli = createOrcaCli('orca', run, {})
	await cli.removeEnvironment('env-1')
	assert.deepEqual(calls[0].args, ['environment', 'rm', '--environment', 'env-1', '--json'])
	assert.deepEqual(await cli.status(), { runtimeId: 'runtime-a' })
})

test('scrubEnv drops only routing variables and the worker-only Electron flag', () => {
	assert.deepEqual(
		scrubEnv({
			A: '1',
			orca_environment: 'x',
			ORCA_REMOTE_PAIRING: 'y',
			ELECTRON_RUN_AS_NODE: '1',
			ORCA_USER_DATA_PATH: '/profile',
			B: undefined
		}),
		{ A: '1', ORCA_USER_DATA_PATH: '/profile' }
	)
})

test('finds the orca CLI: setting, ORCA_CLI_COMMAND, the app install, then a safe fallback', () => {
	assert.equal(resolveOrcaBinary({ configured: '/x/orca', platform: 'linux', env: {}, execPath: '/opt/orca/orca' }), '/x/orca')
	assert.equal(
		resolveOrcaBinary({ configured: '', platform: 'linux', env: { ORCA_CLI_COMMAND: '/y/orca' }, execPath: '/opt/orca/orca' }),
		'/y/orca'
	)
	const custom = '/Volumes/Apps/Orca.app/Contents'
	const fromResources = resolveOrcaBinary({
		configured: '',
		platform: 'darwin',
		env: {},
		execPath: `${custom}/MacOS/Orca`,
		resourcesPath: `${custom}/Resources`,
		exists: (p) => p === `${custom}/Resources/bin/orca`
	})
	assert.equal(fromResources, `${custom}/Resources/bin/orca`)
	const fromExecPath = resolveOrcaBinary({
		configured: '',
		platform: 'darwin',
		env: {},
		execPath: `${custom}/MacOS/Orca`,
		exists: (p) => p === `${custom}/Resources/bin/orca`
	})
	assert.equal(fromExecPath, `${custom}/Resources/bin/orca`, 'Orca forks workers with its own executable')
	const windows = resolveOrcaBinary({
		configured: '',
		platform: 'win32',
		env: {},
		execPath: 'D:\\Apps\\orca\\Orca.exe',
		exists: (p) => p === 'D:\\Apps\\orca\\resources\\bin\\orca.exe'
	})
	assert.equal(windows, 'D:\\Apps\\orca\\resources\\bin\\orca.exe')
	assert.equal(
		resolveOrcaBinary({ configured: '', platform: 'linux', env: {}, execPath: '/usr/bin/node', exists: () => false }),
		'orca-ide',
		'never a bare `orca` on Linux, which is usually the screen reader'
	)
	assert.equal(resolveOrcaBinary({ configured: '', platform: 'darwin', env: {}, execPath: '/n', exists: () => false }), 'orca')
})
