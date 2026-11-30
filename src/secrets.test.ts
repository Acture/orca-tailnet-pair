import { assert, test } from 'orca/testing'
import { checkPeerLink, redactSecrets, safeMessage, summarizeLink } from './secrets.ts'
import { FAKE_TOKEN, fakeLink } from './test-helpers.ts'

test('summarizes a link without returning its token', () => {
	const summary = summarizeLink(fakeLink('ws://host-b.tail0000.ts.net:6768'))
	assert.deepEqual(summary, { endpoint: 'ws://host-b.tail0000.ts.net:6768', host: 'host-b.tail0000.ts.net', scope: 'runtime' })
	assert.ok(!JSON.stringify(summary).includes(FAKE_TOKEN))
})

test('rejects things that are not access links', () => {
	assert.equal(summarizeLink('https://example.com/pair?code=abc'), null)
	assert.equal(summarizeLink('orca://pairing?code=abc'), null)
	assert.equal(summarizeLink('orca://pair?code=***'), null)
	assert.equal(summarizeLink(fakeLink('http://host-b:6768')), null)
	assert.equal(summarizeLink(fakeLink('ws://host-b:6768', {}, '')), null)
})

test('accepts a peer link only for that peer and never a phone link', () => {
	const addresses = ['host-b.tail0000.ts.net', '100.64.0.2', 'fd7a:115c:a1e0::2']
	assert.equal(checkPeerLink(fakeLink('ws://host-b.tail0000.ts.net:6768'), addresses).ok, true)
	assert.equal(checkPeerLink(fakeLink('ws://[fd7a:115c:a1e0::2]:6768'), addresses).ok, true)
	const elsewhere = checkPeerLink(fakeLink('ws://100.64.0.9:6768'), addresses)
	assert.equal(elsewhere.ok, false)
	const phone = checkPeerLink(fakeLink('ws://100.64.0.2:6768', { scope: 'mobile' }), addresses)
	assert.equal(phone.ok, false)
	assert.equal(checkPeerLink(42, addresses).ok, false)
})

test('redacts links, codes, JSON secrets and long tokens', () => {
	const link = fakeLink('ws://100.64.0.2:6768')
	const text = `failed: ${link} and {"deviceToken":"${FAKE_TOKEN}","pairingUrl":"x"} code=${'Z'.repeat(50)}`
	const redacted = redactSecrets(text)
	assert.ok(!redacted.includes(FAKE_TOKEN))
	assert.ok(!redacted.includes(link))
	assert.ok(redacted.includes('orca://pair?<redacted>'))
	assert.ok(!redacted.includes('Z'.repeat(50)))
	assert.equal(safeMessage('a\n  b'), 'a b')
	assert.equal(safeMessage('x'.repeat(10) + ' ' + 'y'.repeat(300), 20).length, 20)
})
