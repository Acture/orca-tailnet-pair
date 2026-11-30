// The panel <-> worker contract and the shapes both sides read. Declared once; src/panel.tsx and
// src/worker.ts both import it. Nothing here ever carries an access link, token or key.

/** This plugin's version; peers see it in the beacon's hello. */
export const PLUGIN_VERSION = '0.0.3'

/** Version of the HTTP protocol two copies of this plugin speak to each other. */
export const BEACON_PROTOCOL = 1

/** What the panel shows for a peer, most urgent first in the list. */
export type PeerStatus =
	| 'needs-approval'
	| 'needs-repair'
	| 'error'
	| 'pairing'
	| 'waiting-for-peer'
	| 'busy'
	| 'paired'
	| 'orca-only'
	| 'no-orca'
	| 'ignored'
	| 'untrusted'
	| 'offline'

/**
 * How a saved environment reaches its peer:
 * `magicdns` by MagicDNS name (survives IP changes), `ip` by the peer's current Tailscale IP
 * (works until the IP changes), `stale` by an address the peer no longer has, `other` by an
 * address that is not a Tailscale one (a tunnel or LAN address).
 */
export type AddressState = 'magicdns' | 'ip' | 'stale' | 'other'

export type PeerEnvironment = {
	id: string
	name: string
	/** The saved WebSocket endpoint, such as ws://host-b.tail0000.ts.net:6768 (no secrets). */
	endpoint: string
	host: string
	addressState: AddressState
	/**
	 * Whether it is known to be this peer's server: saved by this plugin from the peer's link,
	 * named by Orca from the server key in the peer's link, or dialing the peer's current address.
	 * Otherwise it is a guess (an old address, a name, or a runtime id the peer reported about itself).
	 */
	verified: boolean
}

export type PeerView = {
	/** Tailscale stable node id. */
	id: string
	/** Short display name: the MagicDNS label, else the host name. */
	name: string
	/** MagicDNS name without the trailing dot. */
	dnsName: string | null
	ips: string[]
	os: string | null
	online: boolean
	/** Epoch ms Tailscale last saw it; null when it is online or never seen. */
	lastSeen: number | null
	trusted: boolean
	trustReason: string
	/** Whether Orca runs there: its runtime port answers, or this plugin answers. */
	orca: 'yes' | 'no' | 'unknown'
	orcaPortOpen: boolean | null
	/** This plugin's version on the peer, when its beacon answered us. */
	pluginVersion: string | null
	/** The peer runs this plugin but does not trust this machine. */
	pluginRefusesUs: boolean
	/**
	 * The peer's plugin turned the last hello away under load. What it said before, if anything,
	 * still stands; it is asked again on the next scan.
	 */
	pluginBusy: boolean
	latencyMs: number | null
	/** The address this machine saves the peer under: MagicDNS name or Tailscale IP. */
	address: string | null
	addressKind: 'magicdns' | 'ip' | null
	approved: boolean
	ignored: boolean
	/** When the peer asked this machine to pair and is waiting for approval here. */
	requestedAt: number | null
	/** This machine's saved environment for the peer. */
	environment: PeerEnvironment | null
	/** Whether the peer has saved this machine (from its beacon); null when unknown. */
	peerHasUs: boolean | null
	/** Whether the peer has approved this machine (from its beacon); null when unknown. */
	peerApprovedUs: boolean | null
	status: PeerStatus
	message: string
	lastError: string | null
	/** Approve the peer: lets it pair with this machine, whether or not it is saved here. */
	canApprove: boolean
	/** Ask the approved peer for a link again (after a problem, or while waiting on it). */
	canPair: boolean
	canRepair: boolean
	canIgnore: boolean
}

export type TailscaleState = 'running' | 'stopped' | 'needs-login' | 'missing' | 'error' | 'unknown'

/**
 * What running the Tailscale CLI looked like when it failed, so the failure can be diagnosed from
 * the panel and the log. The output excerpts have anything token-like redacted.
 */
export type TailscaleDiagnostics = {
	/** The executable that was run, such as /usr/local/bin/tailscale. */
	binary: string
	/** Its arguments: fixed Tailscale subcommands, never anything secret. */
	args: string[]
	exitCode: number | null
	/** The signal that ended it, such as SIGTERM after a timeout. */
	signal: string | null
	/** Why it could not run or be read (ENOENT, EACCES, a timeout, too much output); else null. */
	error: string | null
	/** The start of its error output (about 300 characters), redacted; empty when there was none. */
	stderr: string
	/** The start of its standard output, redacted; empty when there was none. */
	stdout: string
}

export type TailnetSnapshot = {
	version: string
	enabled: boolean
	scanning: boolean
	scannedAt: number | null
	tailscale: {
		state: TailscaleState
		message: string
		selfName: string | null
		selfDnsName: string | null
		magicDns: boolean
		/** The Tailscale CLI this plugin runs, once it has looked for one. */
		cli: string | null
		/** What the last failed `tailscale status` looked like; null while it works. */
		diagnostics: TailscaleDiagnostics | null
	}
	orcaCli: { ok: boolean | null; message: string }
	beacon: { listening: boolean; port: number; addresses: string[]; message: string }
	autoApprove: boolean
	trustSummary: string
	peers: PeerView[]
	counts: {
		peers: number
		orca: number
		paired: number
		needsApproval: number
		needsRepair: number
		waiting: number
		errors: number
	}
}

declare module 'orca' {
	interface PluginRequests {
		/** The current state, from memory; never waits on the network. */
		'tailnet.state': { output: TailnetSnapshot }
		/** Starts a scan in the background and answers at once. */
		'tailnet.scan': { output: TailnetSnapshot }
		/**
		 * Approves a peer (one Pair press): it may now get an access link to this machine. Pairs with
		 * it in the background too, unless this machine already has it saved.
		 */
		'tailnet.approve': { input: { peerId: string }; output: TailnetSnapshot }
		/** Stops pairing with a peer and refuses its requests. */
		'tailnet.ignore': { input: { peerId: string }; output: TailnetSnapshot }
		'tailnet.unignore': { input: { peerId: string }; output: TailnetSnapshot }
		/**
		 * Re-pairs a peer whose saved address is out of date. Orca has no supported in-place
		 * update, so this removes the environment and saves a new one under the same name, which
		 * gets a new id. Refused unless `confirm` is true, and bound to the environment the person
		 * confirmed (`envId` and `endpoint`): if anything about it changes before the removal, the
		 * repair stops and must be confirmed again.
		 */
		'tailnet.repair': {
			input: { peerId: string; envId: string; endpoint: string; confirm: boolean }
			output: TailnetSnapshot
		}
	}
	interface PluginPanelEvents {
		/** Posted to open panels when the state changes. */
		'tailnet.changed': TailnetSnapshot
	}
}
