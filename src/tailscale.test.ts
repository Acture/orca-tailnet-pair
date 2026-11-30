import { assert, test } from 'orca/testing'
import type { CommandRunner } from './exec.ts'
import {
	classifyMembership,
	createTailscaleClient,
	parseStatus,
	parseWhois,
	resolveTailscaleBinary,
	TailscaleError
} from './tailscale.ts'
import { fixture } from './test-helpers.ts'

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
		['host-b', 'host-c', 'host-d', 'host-e', 'host-f', 'host-g', 'us-test-wg-001']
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
	assert.equal((await ok.status()).peers.length, 7)
})
