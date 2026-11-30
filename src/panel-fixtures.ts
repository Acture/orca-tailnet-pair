// Sample worker answers for the panel's tests and `orca plugin check` scenarios. Orca never loads
// this file at runtime.
import type { PeerView, TailnetSnapshot } from './protocol.ts'

const NOW = 1_795_000_000_000

function peer(view: Partial<PeerView> & Pick<PeerView, 'id' | 'name' | 'status' | 'message'>): PeerView {
	return {
		dnsName: `${view.name}.tail0000.ts.net`,
		ips: ['100.64.0.2'],
		os: 'linux',
		online: true,
		lastSeen: null,
		trusted: true,
		trustReason: 'owned by your Tailscale user',
		orca: 'yes',
		orcaPortOpen: true,
		pluginVersion: '0.0.1',
		pluginRefusesUs: false,
		pluginBusy: false,
		latencyMs: 12,
		address: `${view.name}.tail0000.ts.net`,
		addressKind: 'magicdns',
		approved: false,
		ignored: false,
		requestedAt: null,
		environment: null,
		peerHasUs: null,
		peerApprovedUs: null,
		lastError: null,
		canApprove: false,
		canPair: false,
		canRepair: false,
		canIgnore: true,
		...view
	}
}

export const PEERS: PeerView[] = [
	peer({
		id: 'nB000000002CNTRL',
		name: 'host-b',
		status: 'needs-approval',
		message: 'host-b asked to pair with this machine. Press Pair to approve.',
		requestedAt: NOW - 60_000,
		canApprove: true
	}),
	peer({
		id: 'nC000000003CNTRL',
		name: 'host-c',
		ips: ['100.64.0.3'],
		status: 'needs-repair',
		message: 'host-c still points at 100.64.0.98, an old address of host-c. Repair re-pairs it.',
		approved: true,
		environment: {
			id: 'env-c',
			name: 'host-c',
			endpoint: 'ws://100.64.0.98:6768',
			host: '100.64.0.98',
			addressState: 'stale',
			verified: true
		},
		canRepair: true
	}),
	peer({
		id: 'nD000000004CNTRL',
		name: 'host-d',
		ips: ['100.64.0.4'],
		status: 'paired',
		message: 'Saved as host-d by MagicDNS name.',
		approved: true,
		peerHasUs: true,
		peerApprovedUs: true,
		environment: {
			id: 'env-d',
			name: 'host-d',
			endpoint: 'ws://host-d.tail0000.ts.net:6768',
			host: 'host-d.tail0000.ts.net',
			addressState: 'magicdns',
			verified: true
		}
	}),
	peer({
		id: 'nE000000005CNTRL',
		name: 'host-e',
		dnsName: 'host-e.other0000.ts.net',
		ips: ['100.64.0.5'],
		status: 'untrusted',
		message: 'Not trusted: shared in from another tailnet.',
		trusted: false,
		trustReason: 'shared in from another tailnet',
		orca: 'unknown',
		orcaPortOpen: null,
		pluginVersion: null,
		latencyMs: null,
		address: null,
		addressKind: null,
		canIgnore: false
	}),
	peer({
		id: 'nF000000006CNTRL',
		name: 'host-f',
		ips: ['100.64.0.6'],
		status: 'offline',
		message: 'Offline.',
		online: false,
		lastSeen: NOW - 3 * 60 * 60 * 1000,
		orca: 'unknown',
		orcaPortOpen: null,
		pluginVersion: null,
		latencyMs: null,
		address: null,
		addressKind: null
	})
]

/** A Tailscale CLI that failed, as the worker reports it (the macOS app started as the app). */
export const TAILSCALE_FAILED: TailnetSnapshot['tailscale'] = {
	state: 'error',
	message: 'tailscale status failed (exit code 0): it printed nothing.',
	selfName: null,
	selfDnsName: null,
	magicDns: false,
	cli: '/Applications/Tailscale.app/Contents/MacOS/Tailscale',
	diagnostics: {
		binary: '/Applications/Tailscale.app/Contents/MacOS/Tailscale',
		args: ['status', '--json'],
		exitCode: 0,
		signal: null,
		error: null,
		stderr: '',
		stdout: ''
	}
}

export function snapshotWith(peers: PeerView[], overrides: Partial<TailnetSnapshot> = {}): TailnetSnapshot {
	return {
		version: '0.0.2',
		enabled: true,
		scanning: false,
		scannedAt: NOW,
		tailscale: {
			state: 'running',
			message: 'Connected as host-a.',
			selfName: 'host-a',
			selfDnsName: 'host-a.tail0000.ts.net',
			magicDns: true,
			cli: '/usr/local/bin/tailscale',
			diagnostics: null
		},
		orcaCli: { ok: true, message: 'Using orca.' },
		beacon: { listening: true, port: 6767, addresses: ['100.64.0.1'], message: 'Listening on port 6767.' },
		autoApprove: false,
		trustSummary: 'Trusts machines of your Tailscale user.',
		peers,
		counts: {
			peers: peers.length,
			orca: peers.filter((p) => p.orca === 'yes').length,
			paired: peers.filter((p) => p.status === 'paired').length,
			needsApproval: peers.filter((p) => p.status === 'needs-approval').length,
			needsRepair: peers.filter((p) => p.status === 'needs-repair').length,
			waiting: peers.filter((p) => p.status === 'waiting-for-peer').length,
			errors: peers.filter((p) => p.status === 'error').length
		},
		...overrides
	}
}

export const SAMPLE = snapshotWith(PEERS)
