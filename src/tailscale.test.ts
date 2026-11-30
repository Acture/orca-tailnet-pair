import { assert, test } from 'orca/testing'
import { runCommand, type CommandOptions, type CommandResult, type CommandRunner } from './exec.ts'
import {
	classifyMembership,
	createTailscaleClient,
	isMobileNode,
	MAC_APP_CLI,
	parseStatus,
	parseWhois,
	resolveTailscaleBinary,
	TailscaleError,
	tailscaleEnv
} from './tailscale.ts'
import { fixture } from './test-helpers.ts'

/** A runner that answers every call with `result`. */
const answering =
	(result: Partial<CommandResult>): CommandRunner =>
	async () => ({ ok: false, code: 1, stdout: '', stderr: '', timedOut: false, notFound: false, errno: null, signal: null, ...result })

/** The error a promise rejects with, or null. */
async function failure(promise: Promise<unknown>): Promise<TailscaleError | null> {
	return promise.then(
		() => null,
		(error: unknown) => (error instanceof TailscaleError ? error : null)
	)
}

/** The fixture with a self whose host name is not ASCII and has spaces, as a Mac's often is. */
function nonAsciiStatus(): Record<string, unknown> {
	const json = JSON.parse(JSON.stringify(fixture('tailscale-status.json'))) as { Self: Record<string, unknown> }
	json.Self.HostName = '测试机的 MacBook Pro'
	return json
}

test('parses tailscale status: self, peers, flags and MagicDNS', () => {
	const status = parseStatus(fixture('tailscale-status.json'))
	assert.equal(status.running, true)
	assert.equal(status.magicDnsEnabled, true)
	assert.equal(status.magicDnsSuffix, 'tail0000.ts.net')
	assert.equal(status.self?.name, 'host-a')
	assert.equal(status.self?.dnsName, 'host-a.tail0000.ts.net')
	assert.deepEqual(status.self?.ips, ['100.64.0.1', 'fd7a:115c:a1e0::1'])
	assert.deepEqual(
		status.peers.map((p) => p.name),
		['host-b', 'host-c', 'host-d', 'host-e', 'host-f', 'host-g', 'phone-a', 'tablet-a', 'tv-a', 'us-test-wg-001']
	)
	const byName = Object.fromEntries(status.peers.map((p) => [p.name, p]))
	assert.equal(byName['host-b'].id, 'nB000000002CNTRL')
	assert.equal(byName['host-b'].userId, 1001)
	assert.equal(byName['host-b'].online, true)
	assert.equal(byName['host-b'].membership, 'member')
	assert.deepEqual(byName['host-c'].tags, ['tag:orca'])
	assert.equal(byName['host-f'].online, false)
	assert.equal(byName['host-f'].lastSeen, Date.parse('2026-11-29T20:00:00Z'))
	assert.equal(byName['us-test-wg-001'].mullvad, true)
	assert.equal(byName['us-test-wg-001'].lastSeen, null)
	assert.equal(status.self?.membership, 'member')
})

test('membership comes from the tailnet domain, not from ShareeNode alone', () => {
	const status = parseStatus(fixture('tailscale-status.json'))
	const byName = Object.fromEntries(status.peers.map((p) => [p.name, p]))
	// Shared into this tailnet: Tailscale does not set ShareeNode on it; its domain gives it away.
	assert.equal(byName['host-e'].membership, 'shared-in')
	// ShareeNode is the other direction: someone this tailnet shares with.
	assert.equal(byName['host-g'].membership, 'sharee')
	assert.equal(byName['us-test-wg-001'].membership, 'shared-in')

	// Closed by default: without a tailnet domain, or without a MagicDNS name, nothing is a member.
	const raw = fixture('tailscale-status.json') as Record<string, unknown>
	const noDomain = parseStatus({
		...raw,
		MagicDNSSuffix: '',
		CurrentTailnet: null,
		Self: { ...(raw.Self as Record<string, unknown>), DNSName: '' }
	})
	assert.ok(noDomain.peers.every((p) => p.membership !== 'member'), 'nothing is a member when the domain is unknown')
	assert.equal(noDomain.peers.find((p) => p.name === 'host-b')?.membership, 'unknown')
	assert.equal(classifyMembership({}, null, 'tail0000.ts.net'), 'unknown')
	assert.equal(classifyMembership({}, 'a.b.tail0000.ts.net', 'tail0000.ts.net'), 'unknown')
	assert.equal(classifyMembership({}, 'host-x.tail0000.ts.net.evil.example', 'tail0000.ts.net'), 'shared-in')
	assert.equal(classifyMembership({}, 'host-x.tail0000.ts.net', 'tail0000.ts.net'), 'member')
	// The domain can come from this machine's own name when Tailscale does not report it.
	const fromSelf = parseStatus({ ...raw, MagicDNSSuffix: '', CurrentTailnet: null })
	assert.equal(fromSelf.magicDnsSuffix, 'tail0000.ts.net')
	assert.equal(fromSelf.peers.find((p) => p.name === 'host-b')?.membership, 'member')
})

test('a stopped backend parses as not running with no peers', () => {
	const status = parseStatus(fixture('tailscale-status-stopped.json'))
	assert.equal(status.running, false)
	assert.equal(status.backendState, 'Stopped')
	assert.deepEqual(status.peers, [])
	assert.equal(status.self?.dnsName, null)
})

test('parses whois', () => {
	assert.deepEqual(parseWhois(fixture('tailscale-whois-host-b.json')), {
		nodeId: 'nB000000002CNTRL',
		userId: 1001,
		tags: []
	})
	assert.equal(parseWhois({}), null)
	assert.equal(parseWhois(null), null)
})

test('finds the tailscale binary in known places, else on PATH', () => {
	const exists = (p: string) => p === '/Applications/Tailscale.app/Contents/MacOS/Tailscale'
	assert.equal(
		resolveTailscaleBinary({ configured: '', platform: 'darwin', exists }),
		'/Applications/Tailscale.app/Contents/MacOS/Tailscale'
	)
	assert.equal(resolveTailscaleBinary({ configured: '', platform: 'linux', exists: () => false }), 'tailscale')
	assert.equal(resolveTailscaleBinary({ configured: '/opt/ts', platform: 'linux' }), '/opt/ts')
	const win = resolveTailscaleBinary({
		configured: '',
		platform: 'win32',
		env: { ProgramFiles: 'D:\\Apps' },
		exists: (p) => p.toLowerCase().includes('apps') && p.endsWith('tailscale.exe')
	})
	assert.match(win, /Apps.Tailscale.tailscale\.exe$/)
})

test('the client reports a missing CLI, a stopped service and bad output distinctly', async () => {
	const runner = (result: Partial<Awaited<ReturnType<CommandRunner>>>): CommandRunner => async () => ({
		ok: false,
		code: 1,
		stdout: '',
		stderr: '',
		timedOut: false,
		notFound: false,
		...result
	})
	const missing = createTailscaleClient('tailscale', runner({ notFound: true, code: null }))
	await assert.rejects(missing.status(), (e) => e instanceof TailscaleError && e.kind === 'missing')
	const stopped = createTailscaleClient(
		'tailscale',
		runner({ stderr: "failed to connect to local tailscaled; it doesn't appear to be running" })
	)
	await assert.rejects(stopped.status(), (e) => e instanceof TailscaleError && e.kind === 'stopped')
	const garbage = createTailscaleClient('tailscale', runner({ stderr: 'boom' }))
	await assert.rejects(garbage.status(), (e) => e instanceof TailscaleError && e.kind === 'failed')
	const ok = createTailscaleClient(
		'tailscale',
		runner({ ok: true, code: 0, stdout: JSON.stringify(fixture('tailscale-status.json')) })
	)
	assert.equal((await ok.status()).peers.length, 10)
})

test('on macOS a CLI launcher or Homebrew CLI comes before the app, which is still found', () => {
	const mac = (present: string[], env: NodeJS.ProcessEnv = {}) =>
		resolveTailscaleBinary({ configured: '', platform: 'darwin', env, exists: (p) => present.includes(p) })
	// The Standalone app's CLI integration installs this launcher; the app itself stays installed.
	assert.equal(mac(['/usr/local/bin/tailscale', MAC_APP_CLI]), '/usr/local/bin/tailscale')
	assert.equal(mac(['/opt/homebrew/bin/tailscale', MAC_APP_CLI]), '/opt/homebrew/bin/tailscale')
	assert.equal(mac([MAC_APP_CLI]), MAC_APP_CLI)
	const inHome = '/Users/someone/Applications/Tailscale.app/Contents/MacOS/Tailscale'
	assert.equal(mac([inHome], { HOME: '/Users/someone' }), inHome)
	assert.equal(mac([]), 'tailscale')
	// A configured path to the app itself means the CLI inside it.
	assert.equal(resolveTailscaleBinary({ configured: '/Applications/Tailscale.app/', platform: 'darwin' }), MAC_APP_CLI)
	assert.equal(resolveTailscaleBinary({ configured: ' /usr/local/bin/tailscale ', platform: 'darwin' }), '/usr/local/bin/tailscale')
	assert.equal(resolveTailscaleBinary({ configured: '/opt/tools/ts.app', platform: 'linux' }), '/opt/tools/ts.app')
})

test('the CLI runs with TAILSCALE_BE_CLI=1 and a full PATH, whatever environment Orca was started with', () => {
	// Orca started from the Dock: launchd's PATH and none of a shell's variables.
	const dock = { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', HOME: '/Users/someone', ELECTRON_RUN_AS_NODE: '1' }
	const env = tailscaleEnv(dock, 'darwin', { home: '/Users/elsewhere', name: 'someone' })
	assert.equal(env.TAILSCALE_BE_CLI, '1')
	assert.equal(env.PATH, '/usr/bin:/bin:/usr/sbin:/sbin:/usr/local/bin:/opt/homebrew/bin')
	assert.equal(env.HOME, '/Users/someone', 'a HOME it has is kept')
	assert.equal(env.USER, 'someone', 'a missing USER is filled in')
	assert.equal(env.LOGNAME, 'someone')
	assert.equal(env.ELECTRON_RUN_AS_NODE, '1', 'everything else passes through')
	assert.equal(dock.PATH, '/usr/bin:/bin:/usr/sbin:/sbin', "the worker's own environment is left alone")
	assert.equal(tailscaleEnv({}, 'darwin').PATH, '/usr/local/bin:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin')

	const linux = tailscaleEnv({ PATH: '/usr/bin' }, 'linux')
	assert.equal(linux.TAILSCALE_BE_CLI, undefined)
	assert.equal(linux.PATH, '/usr/bin:/usr/local/bin:/bin:/usr/sbin:/sbin')
	assert.deepEqual(tailscaleEnv({ Path: 'C:\\Windows' }, 'win32'), { Path: 'C:\\Windows' })
})

test('the client runs status and whois with that environment and room for a large tailnet', async () => {
	const seen: CommandOptions[] = []
	const capture: CommandRunner = async (_file, args, options) => {
		seen.push(options)
		return {
			ok: true,
			code: 0,
			stdout: JSON.stringify(args[0] === 'status' ? fixture('tailscale-status.json') : {}),
			stderr: '',
			timedOut: false,
			notFound: false
		}
	}
	const client = createTailscaleClient('/usr/local/bin/tailscale', capture, { env: { TAILSCALE_BE_CLI: '1' } })
	await client.status()
	await client.whois('100.64.0.2')
	assert.deepEqual(
		seen.map((o) => o.env?.TAILSCALE_BE_CLI),
		['1', '1']
	)
	assert.ok((seen[0].maxBuffer ?? 0) >= 32 * 1024 * 1024)
})

test('a failed status says which binary ran, how it ended and what it printed, with tokens redacted', async () => {
	const failed = await failure(
		createTailscaleClient(
			'/usr/local/bin/tailscale',
			answering({
				code: 1,
				stderr: 'backend error: bad key tskey-auth-kAbC123-XyZ789, log in at https://login.tailscale.com/a/1a2b3c4d5e6f\nsecond line',
				stdout: '{"partial":'
			})
		).status()
	)
	assert.ok(failed)
	assert.equal(failed.kind, 'failed')
	assert.match(failed.message, /^tailscale status failed \(exit code 1\): backend error: bad key tskey-<redacted>/)
	assert.deepEqual(failed.diagnostics, {
		binary: '/usr/local/bin/tailscale',
		args: ['status', '--json'],
		exitCode: 1,
		signal: null,
		error: null,
		stderr: 'backend error: bad key tskey-<redacted>, log in at https://login.tailscale.com/a/<redacted> second line',
		stdout: '{"partial":'
	})
	const shown = JSON.stringify({ message: failed.message, diagnostics: failed.diagnostics })
	assert.ok(!shown.includes('kAbC123') && !shown.includes('1a2b3c4d5e6f'), shown)

	// Long output is cut to about 300 characters.
	const long = await failure(createTailscaleClient('tailscale', answering({ stderr: 'word '.repeat(200) })).status())
	assert.ok(long?.diagnostics && long.diagnostics.stderr.length <= 300 && long.diagnostics.stderr.endsWith('…'))
})

test("the macOS app binary that prints nothing is reported as such, with what to do", async () => {
	const silent = await failure(createTailscaleClient(MAC_APP_CLI, answering({ ok: true, code: 0 })).status())
	assert.ok(silent)
	assert.equal(silent.kind, 'failed')
	assert.match(silent.message, /^tailscale status failed \(exit code 0\): it printed nothing\. The Tailscale app may have started as the app/)
	assert.deepEqual(
		{ exitCode: silent.diagnostics?.exitCode, stderr: silent.diagnostics?.stderr, stdout: silent.diagnostics?.stdout },
		{ exitCode: 0, stderr: '', stdout: '' }
	)
	// The hint is only for the app binary.
	const other = await failure(createTailscaleClient('/usr/local/bin/tailscale', answering({ ok: true, code: 0 })).status())
	assert.equal(other?.message, 'tailscale status failed (exit code 0): it printed nothing.')
})

test('a CLI that cannot run, times out or floods its output says so', async () => {
	const denied = await failure(
		createTailscaleClient('/usr/local/bin/tailscale', answering({ notFound: true, code: null, errno: 'EACCES' })).status()
	)
	assert.equal(denied?.kind, 'missing')
	assert.match(denied?.message ?? '', /^\/usr\/local\/bin\/tailscale cannot be run \(permission denied\)/)
	assert.equal(denied?.diagnostics?.error, 'EACCES')

	const missing = await failure(
		createTailscaleClient('/usr/local/bin/tailscale', answering({ notFound: true, code: null, errno: 'ENOENT' })).status()
	)
	assert.match(missing?.message ?? '', /was not found at \/usr\/local\/bin\/tailscale/)

	const slow = await failure(
		createTailscaleClient('tailscale', answering({ timedOut: true, code: null, signal: 'SIGTERM' })).status()
	)
	assert.equal(slow?.message, 'tailscale status did not answer within 8 s.')
	assert.deepEqual([slow?.diagnostics?.error, slow?.diagnostics?.signal], ['timed out', 'SIGTERM'])

	const flood = await failure(
		createTailscaleClient(
			'tailscale',
			answering({ code: null, errno: 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER', signal: 'SIGTERM' })
		).status()
	)
	assert.match(flood?.message ?? '', /more than this plugin reads/)
	assert.equal(flood?.diagnostics?.error, 'too much output')

	// A stopped service is still told apart, and keeps what it printed.
	const stopped = await failure(
		createTailscaleClient('tailscale', answering({ stderr: "failed to connect to local tailscaled; it doesn't appear to be running" })).status()
	)
	assert.equal(stopped?.kind, 'stopped')
	assert.match(stopped?.diagnostics?.stderr ?? '', /failed to connect/)
})

test('a non-ASCII host name with spaces parses', () => {
	const status = parseStatus(nonAsciiStatus())
	assert.equal(status.running, true)
	assert.equal(status.self?.hostName, '测试机的 MacBook Pro')
	assert.equal(status.self?.name, 'host-a', 'named by its MagicDNS label')
})

/**
 * Acts like the macOS app's executable: the CLI only when its environment says so (Tailscale
 * checks SHLVL, TERM, TERM_PROGRAM and PS1, or TAILSCALE_BE_CLI=1); otherwise it starts as the
 * app, prints nothing and exits 0. Its JSON is written in two parts, split inside a character.
 */
function fakeMacApp(status: unknown): string {
	return `
const e = process.env
const cli = e.TAILSCALE_BE_CLI === '1' || ['SHLVL', 'TERM', 'TERM_PROGRAM', 'PS1'].some((k) => e[k])
if (!cli) process.exit(0)
if (process.argv[1] !== 'status') process.exit(2)
const json = Buffer.from(JSON.stringify(${JSON.stringify(status)}))
const cut = json.indexOf(Buffer.from('机')) + 1
process.stdout.write(json.subarray(0, cut))
setTimeout(() => process.stdout.write(json.subarray(cut)), 20)
`
}

test('from a Dock-launched Orca, the macOS app answers as the CLI once told to, non-ASCII names intact', async () => {
	const script = fakeMacApp(nonAsciiStatus())
	const run: CommandRunner = (_file, args, options) => runCommand(process.execPath, ['-e', script, '--', ...args], options)
	// The worker's environment when Orca starts from the Dock: none of a shell's variables.
	const dock: NodeJS.ProcessEnv = {}
	for (const [key, value] of Object.entries(process.env)) {
		if (!['SHLVL', 'TERM', 'TERM_PROGRAM', 'PS1', 'TAILSCALE_BE_CLI'].includes(key.toUpperCase())) {
			dock[key] = value
		}
	}

	// As 0.0.1 ran it, with the worker's own environment: the app starts as the app, silently.
	const before = await failure(createTailscaleClient(MAC_APP_CLI, run, { env: dock, timeoutMs: 20_000 }).status())
	assert.match(before?.message ?? '', /\(exit code 0\): it printed nothing/)

	// With the environment this plugin builds (PATH aside: this test may run on Windows).
	const built = tailscaleEnv(dock, 'darwin')
	const env: NodeJS.ProcessEnv = { ...dock }
	for (const [key, value] of Object.entries(built)) {
		if (key.toUpperCase() !== 'PATH') {
			env[key] = value
		}
	}
	const status = await createTailscaleClient(MAC_APP_CLI, run, { env, timeoutMs: 20_000 }).status()
	assert.equal(status.running, true)
	assert.equal(status.self?.hostName, '测试机的 MacBook Pro')
	assert.equal(status.peers.length, 10)
})

test('phones, tablets and TVs are told apart by the OS Tailscale reports', () => {
	for (const os of ['iOS', 'iPadOS', 'android', 'Android', 'tvOS']) {
		assert.equal(isMobileNode({ os }), true, os)
	}
	for (const os of ['macOS', 'windows', 'linux', 'freebsd', null]) {
		assert.equal(isMobileNode({ os }), false, String(os))
	}
	const byName = Object.fromEntries(parseStatus(fixture('tailscale-status.json')).peers.map((p) => [p.name, p]))
	assert.deepEqual(
		['phone-a', 'tablet-a', 'tv-a', 'host-b'].map((name) => isMobileNode(byName[name])),
		[true, true, true, false]
	)
})
