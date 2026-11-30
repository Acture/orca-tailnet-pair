import { assert, test } from 'orca/testing'
import { parseJsonOutput, runCommand } from './exec.ts'
import { FAKE_TOKEN, fakeLink } from './test-helpers.ts'

test('runs a command and returns its output', async () => {
	const res = await runCommand(process.execPath, ['-e', 'process.stdout.write(JSON.stringify({ok:true}))'], { timeoutMs: 20_000 })
	assert.equal(res.ok, true)
	assert.equal(res.code, 0)
	assert.deepEqual(parseJsonOutput(res.stdout), { ok: true })
})

test('a failing command never echoes its arguments', async () => {
	const secret = fakeLink('ws://100.64.0.2:6768')
	const res = await runCommand(process.execPath, ['-e', 'process.exit(3)', '--', '--pairing-code', secret], {
		timeoutMs: 20_000
	})
	assert.equal(res.ok, false)
	assert.equal(res.code, 3)
	assert.ok(!JSON.stringify(res).includes(FAKE_TOKEN))
})

test('reports a missing executable and a timeout', async () => {
	const missing = await runCommand('definitely-not-a-real-command-tailnet-pair', [], { timeoutMs: 5_000 })
	assert.equal(missing.notFound, true)
	assert.equal(missing.errno, 'ENOENT')
	const slow = await runCommand(process.execPath, ['-e', 'setTimeout(() => {}, 10000)'], { timeoutMs: 300 })
	assert.equal(slow.timedOut, true)
	assert.equal(slow.ok, false)
	assert.equal(slow.signal, 'SIGTERM', 'the timeout says how it ended the command')
	const failed = await runCommand(process.execPath, ['-e', 'process.exit(4)'], { timeoutMs: 20_000 })
	assert.deepEqual([failed.code, failed.errno, failed.signal], [4, null, null])
})

test('parses JSON output even with noise around it', () => {
	assert.deepEqual(parseJsonOutput('warning: x\n{"a":1}\n'), { a: 1 })
	assert.equal(parseJsonOutput(''), null)
	assert.equal(parseJsonOutput('nope'), null)
})
