import { assert, test } from 'orca/testing'
import {
	endpointHost,
	firstLabel,
	hostForUrl,
	isLoopback,
	isMagicDnsName,
	isTailscaleIp,
	normalizeHost,
	normalizeRemoteAddress
} from './net-util.ts'

test('recognizes Tailscale addresses and nothing else', () => {
	assert.equal(isTailscaleIp('100.64.0.1'), true)
	assert.equal(isTailscaleIp('100.127.255.254'), true)
	assert.equal(isTailscaleIp('100.63.0.1'), false)
	assert.equal(isTailscaleIp('100.128.0.1'), false)
	assert.equal(isTailscaleIp('10.0.0.1'), false)
	assert.equal(isTailscaleIp('fd7a:115c:a1e0::2'), true)
	assert.equal(isTailscaleIp('fd7a:115c:a1e1::2'), false)
	assert.equal(isTailscaleIp('::ffff:100.64.0.9'), true)
	assert.equal(isTailscaleIp('host-b.tail0000.ts.net'), false)
	assert.equal(isTailscaleIp('100.64.0'), false)
	assert.equal(isTailscaleIp('100.64.0.256'), false)
})

test('normalizes hosts and remote addresses', () => {
	assert.equal(normalizeHost('Host-B.Tail0000.TS.net.'), 'host-b.tail0000.ts.net')
	assert.equal(normalizeHost('[fd7a:115c:a1e0::2]'), 'fd7a:115c:a1e0::2')
	assert.equal(normalizeHost('fe80::1%eth0'), 'fe80::1')
	assert.equal(normalizeRemoteAddress('::ffff:100.64.0.2'), '100.64.0.2')
	assert.equal(normalizeRemoteAddress(undefined), '')
	assert.equal(firstLabel('host-b.tail0000.ts.net.'), 'host-b')
	assert.equal(isMagicDnsName('host-b.tail0000.ts.net'), true)
	assert.equal(isMagicDnsName('host-b.example.com'), false)
	assert.equal(isLoopback('127.0.0.1'), true)
	assert.equal(isLoopback('::1'), true)
	assert.equal(hostForUrl('fd7a:115c:a1e0::2'), '[fd7a:115c:a1e0::2]')
	assert.equal(hostForUrl('100.64.0.2'), '100.64.0.2')
})

test('reads the host of ws endpoints only', () => {
	assert.equal(endpointHost('ws://100.64.0.2:6768'), '100.64.0.2')
	assert.equal(endpointHost('wss://Host-B.tail0000.ts.net:6768/path'), 'host-b.tail0000.ts.net')
	assert.equal(endpointHost('ws://[fd7a:115c:a1e0::2]:6768'), 'fd7a:115c:a1e0::2')
	assert.equal(endpointHost('http://100.64.0.2:6768'), null)
	assert.equal(endpointHost('not a url'), null)
})
