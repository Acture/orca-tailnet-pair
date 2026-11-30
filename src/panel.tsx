// The Tailnet Pair panel. It only shows what the worker reports and asks it to act; it never sees
// an access link. Orca strips the types and compiles the JSX when the panel loads.
import {
	atom,
	Badge,
	Button,
	Callout,
	Card,
	EmptyState,
	Heading,
	KeyValue,
	plugin,
	read,
	RelativeTime,
	Row,
	set,
	Skeleton,
	Stack,
	Table,
	Text,
	type KeyValueItem,
	type PanelContext,
	type TableRow,
	type Tone
} from 'orca'
import type { PeerStatus, PeerView, TailnetSnapshot, TailscaleDiagnostics } from './protocol.ts'

const snapshot = atom<TailnetSnapshot | null>('snapshot', null)
const selectedId = atom<string | null>('selectedId', null)
const confirmRepairId = atom<string | null>('confirmRepairId', null)
const busy = atom<boolean>('busy', false)
const actionError = atom<string | null>('actionError', null)

export const STATUS_LABEL: Record<PeerStatus, string> = {
	'needs-approval': 'Needs approval',
	'needs-repair': 'Needs repair',
	error: 'Problem',
	pairing: 'Pairing…',
	'waiting-for-peer': 'Waiting for peer',
	busy: 'Busy',
	paired: 'Paired',
	'orca-only': 'Plugin missing',
	'no-orca': 'No Orca',
	ignored: 'Ignored',
	untrusted: 'Not trusted',
	offline: 'Offline'
}

const STATUS_TONE: Record<PeerStatus, Tone> = {
	'needs-approval': 'warning',
	'needs-repair': 'warning',
	error: 'danger',
	pairing: 'accent',
	'waiting-for-peer': 'accent',
	busy: 'neutral',
	paired: 'success',
	'orca-only': 'neutral',
	'no-orca': 'neutral',
	ignored: 'neutral',
	untrusted: 'neutral',
	offline: 'neutral'
}

function errorText(error: unknown): string {
	return error instanceof Error ? error.message : String(error)
}

async function act(run: () => Promise<TailnetSnapshot>): Promise<void> {
	set(busy, true)
	set(actionError, null)
	try {
		set(snapshot, await run())
	} catch (error) {
		set(actionError, errorText(error))
	} finally {
		set(busy, false)
	}
}

const scanNow = () => act(() => plugin.request('tailnet.scan'))
const pair = (peerId: string) => act(() => plugin.request('tailnet.approve', { peerId }))
const ignorePeer = (peerId: string) => {
	set(confirmRepairId, null)
	return act(() => plugin.request('tailnet.ignore', { peerId }))
}
const unignorePeer = (peerId: string) => act(() => plugin.request('tailnet.unignore', { peerId }))
const askRepair = (peerId: string) => {
	set(actionError, null)
	set(confirmRepairId, peerId)
}
const cancelRepair = () => set(confirmRepairId, null)
/** Confirms exactly the environment on screen; the worker refuses if it changed meanwhile. */
const confirmRepair = (peer: PeerView) => {
	set(confirmRepairId, null)
	const env = peer.environment
	if (!env) {
		return Promise.resolve()
	}
	return act(() =>
		plugin.request('tailnet.repair', { peerId: peer.id, envId: env.id, endpoint: env.endpoint, confirm: true })
	)
}

export function setup(ctx: PanelContext): void {
	ctx.subscriptions.push(plugin.on('tailnet.changed', (next) => set(snapshot, next)))
	void plugin
		.request('tailnet.state')
		.then((next) => set(snapshot, next))
		.catch((error) => set(actionError, errorText(error)))
}

function pairedCell(peer: PeerView): string {
	if (peer.status === 'paired') {
		if (peer.peerHasUs === true) return 'Both ways'
		if (peer.peerHasUs === false) return 'This machine only'
	}
	return STATUS_LABEL[peer.status]
}

function orcaCell(peer: PeerView): string {
	if (peer.pluginVersion) return `Yes, plugin ${peer.pluginVersion}`
	if (peer.pluginRefusesUs) return 'Yes, plugin'
	if (peer.pluginBusy) return 'Yes, plugin (busy)'
	if (peer.orca === 'yes') return 'Yes'
	if (peer.orca === 'no') return 'No'
	return '—'
}

function peerRows(peers: readonly PeerView[]): TableRow[] {
	return peers.map((peer) => ({
		key: peer.id,
		cells: {
			name: peer.name,
			orca: orcaCell(peer),
			paired: pairedCell(peer),
			seen: peer.online ? 'Online' : peer.lastSeen ? { type: 'relative', at: peer.lastSeen, format: 'short' } : 'Never',
			latency: peer.latencyMs === null ? '—' : `${peer.latencyMs} ms`
		}
	}))
}

function RepairConfirm({ peer }: { peer: PeerView }) {
	const env = peer.environment
	const name = env?.name ?? peer.name
	const target = peer.address ?? peer.dnsName ?? peer.name
	return (
		<Callout tone="warning" title={`Repair ${name}?`} icon="warning">
			<Stack gap="sm">
				<Text size="sm">
					Orca has no supported way for a plugin to change a saved server's address. Repair removes the
					environment {name} and saves a new one under the same name that dials {target}.
				</Text>
				<Text size="sm" weight="medium">
					The new environment gets a new id. Workspaces, projects, automations and open tabs this machine
					saved under the old id will no longer be linked to it.
				</Text>
				<Text size="sm" muted>
					To keep them instead, cancel and add a fresh access link for this server under Settings → Remote
					Orca Servers → Add Server.
				</Text>
				<Row gap="xs">
					<Button tone="danger" icon="refresh" disabled={read(busy)} onPress={() => confirmRepair(peer)}>
						Confirm repair
					</Button>
					<Button variant="ghost" onPress={cancelRepair}>
						Cancel
					</Button>
				</Row>
			</Stack>
		</Callout>
	)
}

function PeerActions({ peer }: { peer: PeerView }) {
	const isBusy = read(busy)
	return (
		<Row gap="xs" wrap>
			{peer.canApprove ? (
				<Button icon="link" disabled={isBusy} onPress={() => pair(peer.id)}>
					Pair
				</Button>
			) : peer.canPair ? (
				<Button icon="link" disabled={isBusy} onPress={() => pair(peer.id)}>
					Retry
				</Button>
			) : null}
			{peer.canRepair ? (
				<Button icon="wrench" variant="outline" disabled={isBusy} onPress={() => askRepair(peer.id)}>
					Repair…
				</Button>
			) : null}
			{peer.ignored ? (
				<Button variant="outline" disabled={isBusy} onPress={() => unignorePeer(peer.id)}>
					Stop ignoring
				</Button>
			) : peer.canIgnore ? (
				<Button variant="ghost" disabled={isBusy} onPress={() => ignorePeer(peer.id)}>
					Ignore
				</Button>
			) : null}
		</Row>
	)
}

function NeedsYou({ peers }: { peers: readonly PeerView[] }) {
	const confirming = read(confirmRepairId)
	// A repair that stopped stays here with its reason until it succeeds.
	const items = peers.filter(
		(p) =>
			p.status === 'needs-approval' ||
			p.status === 'needs-repair' ||
			(p.status === 'error' && p.canPair) ||
			(p.canRepair && p.lastError !== null)
	)
	if (items.length === 0) {
		return null
	}
	return (
		<Stack gap="sm">
			{items.map((peer) => (
				<Card key={peer.id} title={`${peer.name}: ${STATUS_LABEL[peer.status]}`} description={peer.message}>
					<Stack gap="sm">
						{peer.lastError && peer.lastError !== peer.message ? (
							<Text tone="danger" size="sm">
								{peer.lastError}
							</Text>
						) : null}
						{confirming === peer.id ? <RepairConfirm peer={peer} /> : <PeerActions peer={peer} />}
					</Stack>
				</Card>
			))}
		</Stack>
	)
}

function details(peer: PeerView): KeyValueItem[] {
	const env = peer.environment
	const items: KeyValueItem[] = [
		{ label: 'Status', value: STATUS_LABEL[peer.status], tone: STATUS_TONE[peer.status] },
		{ label: 'MagicDNS name', value: peer.dnsName ?? '—', code: !!peer.dnsName },
		{ label: 'Tailscale IPs', value: peer.ips.join(', ') || '—', code: peer.ips.length > 0 },
		{ label: 'Trust', value: peer.trustReason, tone: peer.trusted ? 'success' : 'neutral' }
	]
	if (peer.address) {
		items.push({
			label: 'Saved by',
			value: `${peer.addressKind === 'magicdns' ? 'MagicDNS name' : 'Tailscale IP'} ${peer.address}`
		})
	}
	if (env) {
		items.push({
			label: env.verified ? 'Environment' : 'Possibly saved as',
			value: `${env.name} (${env.endpoint})${env.verified ? '' : ', not verified'}`,
			...(env.addressState === 'stale' ? { tone: 'warning' as const } : {})
		})
	}
	if (peer.orcaPortOpen !== null) {
		items.push({ label: 'Orca runtime port', value: peer.orcaPortOpen ? 'answers' : 'closed' })
	}
	items.push({
		label: 'Tailnet Pair there',
		value: peer.pluginVersion
			? `version ${peer.pluginVersion}${peer.pluginBusy ? ' (too busy to answer just now)' : ''}`
			: peer.pluginRefusesUs
				? 'runs, but does not trust this machine'
				: peer.pluginBusy
					? 'runs, but was too busy to answer; asked again on the next scan'
					: peer.trusted && peer.online
						? 'not answering'
						: '—'
	})
	if (peer.peerHasUs !== null) {
		items.push({ label: 'Has this machine saved', value: peer.peerHasUs ? 'yes' : 'no' })
	}
	if (peer.os) {
		items.push({ label: 'OS', value: peer.os })
	}
	return items
}

function PeerDetails({ peer }: { peer: PeerView }) {
	const confirming = read(confirmRepairId) === peer.id
	return (
		<Card title={peer.name} description={peer.message}>
			<Stack gap="sm">
				{peer.lastError && peer.lastError !== peer.message ? (
					<Text tone="danger" size="sm">
						{peer.lastError}
					</Text>
				) : null}
				<KeyValue items={details(peer)} />
				{!peer.online && peer.lastSeen ? (
					<Text size="xs" muted>
						Last seen <RelativeTime at={peer.lastSeen} />
					</Text>
				) : null}
				{confirming ? <RepairConfirm peer={peer} /> : <PeerActions peer={peer} />}
			</Stack>
		</Card>
	)
}

/** What the Tailscale CLI was run as and what it gave back, so a failure can be diagnosed. */
export function diagnosticItems(d: TailscaleDiagnostics): KeyValueItem[] {
	const ended = d.signal ? `ended by ${d.signal}` : d.exitCode !== null ? `exit code ${d.exitCode}` : null
	const items: KeyValueItem[] = [
		{ label: 'Command', value: [d.binary, ...d.args].join(' '), code: true },
		{ label: 'Result', value: [ended, d.error].filter((part) => !!part).join(', ') || 'unknown' }
	]
	if (d.stderr) {
		items.push({ label: 'Error output', value: d.stderr, code: true })
	}
	if (d.stdout) {
		items.push({ label: 'Output', value: d.stdout, code: true })
	}
	if (!d.stderr && !d.stdout) {
		items.push({ label: 'Output', value: 'none' })
	}
	return items
}

function TailscaleProblem({ message, diagnostics }: { message: string; diagnostics: TailscaleDiagnostics | null }) {
	if (!diagnostics) {
		return <Text size="sm">{message}</Text>
	}
	return (
		<Stack gap="sm">
			<Text size="sm">{message}</Text>
			<KeyValue items={diagnosticItems(diagnostics)} />
		</Stack>
	)
}

function SystemCallouts({ state }: { state: TailnetSnapshot }) {
	const ts = state.tailscale
	return (
		<Stack gap="sm">
			{!state.enabled ? (
				<Callout tone="neutral" title="Turned off" icon="pause">
					Pairing over the tailnet is turned off in this plugin's settings.
				</Callout>
			) : null}
			{state.enabled && (ts.state === 'missing' || ts.state === 'error') ? (
				<Callout tone="danger" title="Tailscale is not available" icon="error">
					<TailscaleProblem message={ts.message} diagnostics={ts.diagnostics} />
				</Callout>
			) : null}
			{state.enabled && (ts.state === 'stopped' || ts.state === 'needs-login') ? (
				<Callout tone="warning" title="Tailscale is not connected" icon="warning">
					<TailscaleProblem message={ts.message} diagnostics={ts.diagnostics} />
				</Callout>
			) : null}
			{state.enabled && state.orcaCli.ok === false ? (
				<Callout tone="danger" title="The orca command failed" icon="error">
					{state.orcaCli.message}
				</Callout>
			) : null}
			{state.enabled && ts.state === 'running' && !state.beacon.listening ? (
				<Callout tone="warning" title="Peers cannot reach this machine" icon="warning">
					{state.beacon.message}
				</Callout>
			) : null}
		</Stack>
	)
}

export default function Panel() {
	const state = read(snapshot)
	const errText = read(actionError)
	const isBusy = read(busy)

	if (!state) {
		return (
			<Stack gap="md">
				<Heading level={2}>Tailnet Pair</Heading>
				<Skeleton lines={3} label="Loading tailnet peers" />
				{errText ? <Text tone="danger">{errText}</Text> : null}
			</Stack>
		)
	}

	const peers = state.peers
	const chosen = read(selectedId)
	const selected = peers.find((p) => p.id === chosen) ?? null
	const c = state.counts

	return (
		<Stack gap="md">
			<Row justify="between" align="center" wrap>
				<Heading level={2}>Tailnet Pair</Heading>
				<Row gap="xs" wrap>
					{state.tailscale.selfName ? <Badge tone="accent">{state.tailscale.selfName}</Badge> : null}
					{c.paired > 0 ? <Badge tone="success">{`${c.paired} paired`}</Badge> : null}
					{c.needsApproval > 0 ? <Badge tone="warning">{`${c.needsApproval} to approve`}</Badge> : null}
					{c.needsRepair > 0 ? <Badge tone="warning">{`${c.needsRepair} to repair`}</Badge> : null}
				</Row>
			</Row>

			<SystemCallouts state={state} />

			<Row gap="sm" align="center" wrap>
				<Button icon="refresh" disabled={isBusy || state.scanning || !state.enabled} onPress={scanNow}>
					{state.scanning ? 'Scanning…' : 'Scan now'}
				</Button>
				{state.scannedAt ? (
					<Text size="xs" muted>
						Last scan <RelativeTime at={state.scannedAt} />
					</Text>
				) : null}
			</Row>

			{errText ? <Text tone="danger">{errText}</Text> : null}

			<NeedsYou peers={peers} />

			{peers.length === 0 ? (
				<EmptyState
					title="No tailnet peers yet"
					description="Machines on your tailnet show up here once Tailscale is connected and the first scan has run."
					icon="globe"
				/>
			) : (
				<Table
					label="Tailnet peers"
					columns={[
						{ key: 'name', label: 'Peer', minWidth: 'sm' },
						{ key: 'orca', label: 'Orca', width: 'md', hideBelow: 'sm' },
						{ key: 'paired', label: 'Paired', width: 'md' },
						{ key: 'seen', label: 'Last seen', width: 'sm', hideBelow: 'md' },
						{ key: 'latency', label: 'Latency', width: 'sm', align: 'end', hideBelow: 'md' }
					]}
					rows={peerRows(peers)}
					selectionMode="single"
					selected={selected ? [selected.id] : []}
					onSelectionChange={({ keys }) => set(selectedId, keys[0] ?? null)}
					maxHeight="md"
				/>
			)}

			{selected ? <PeerDetails peer={selected} /> : null}

			<Text size="xs" muted>
				{`${state.trustSummary} Auto-approve is ${state.autoApprove ? 'on' : 'off'}. Tailnet Pair ${state.version}.`}
			</Text>
		</Stack>
	)
}
