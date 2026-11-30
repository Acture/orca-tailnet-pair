// The Orca CLI calls this plugin relies on. The plugin host API has no pairing or environment
// methods, so the worker runs the same `orca` commands a person would:
//   orca pair --environment local --address <host> --json   mint an access link for this Orca
//   orca environment add --name <n> --pairing-code <link> --json   save a peer
//   orca environment list --json / rm --environment <id> --json
//   orca status --json   this Orca's runtime id
// Access links appear only in `pair` output and on the `environment add` command line; neither
// is ever logged, returned to the panel or stored.
import { existsSync } from 'node:fs'
import { posix, win32 } from 'node:path'
import type { CommandResult, CommandRunner } from './exec.ts'
import { parseJsonOutput } from './exec.ts'
import { safeMessage } from './secrets.ts'

export type OrcaEnvironment = {
	id: string
	name: string
	/** The preferred endpoint, such as ws://host-b.tail0000.ts.net:6768. */
	endpoint: string | null
	runtimeId: string | null
	/** Owned by another Orca flow (SSH or WSL deployment, cloud workspace): never touched. */
	managed: boolean
}

export type OrcaCliErrorKind =
	| 'missing'
	| 'timeout'
	| 'already-paired'
	| 'name-taken'
	| 'refused'
	| 'unavailable'
	| 'failed'

export class OrcaCliError extends Error {
	readonly kind: OrcaCliErrorKind
	/** For `already-paired`: the name Orca already saved this server under. */
	readonly existingName: string | null
	constructor(kind: OrcaCliErrorKind, message: string, existingName: string | null = null) {
		super(safeMessage(message))
		this.kind = kind
		this.existingName = existingName
	}
}

export type OrcaCli = {
	readonly binary: string
	status(): Promise<{ runtimeId: string | null }>
	listEnvironments(): Promise<OrcaEnvironment[]>
	/** An access link for this Orca that dials `address`. Treat it like a password. */
	mintLink(address: string): Promise<string>
	addEnvironment(name: string, link: string): Promise<{ id: string; name: string }>
	removeEnvironment(id: string): Promise<void>
}

/**
 * Variables that would send a CLI call to another Orca or tie a link to a terminal, plus the
 * ELECTRON_RUN_AS_NODE Orca sets for plugin workers: the CLI should run as from a terminal.
 */
const ROUTING_VARIABLES = [
	'ORCA_PAIRING_CODE',
	'ORCA_REMOTE_PAIRING',
	'ORCA_ENVIRONMENT',
	'ORCA_TERMINAL_HANDLE',
	'ELECTRON_RUN_AS_NODE'
]

export function scrubEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
	const out: NodeJS.ProcessEnv = {}
	for (const [key, value] of Object.entries(env)) {
		if (value !== undefined && !ROUTING_VARIABLES.includes(key.toUpperCase())) {
			out[key] = value
		}
	}
	return out
}

export type OrcaBinaryOptions = {
	configured: string
	platform: NodeJS.Platform
	env: NodeJS.ProcessEnv
	execPath: string
	resourcesPath?: string
	exists?: (path: string) => boolean
}

/**
 * The configured path, else the CLI Orca names in ORCA_CLI_COMMAND, else the one inside this
 * Orca's install, else a known install location. On Linux the last resort is `orca-ide`: a bare
 * `orca` there is usually the GNOME screen reader.
 */
export function resolveOrcaBinary(options: OrcaBinaryOptions): string {
	if (options.configured) {
		return options.configured
	}
	const fromEnv = options.env.ORCA_CLI_COMMAND?.trim()
	if (fromEnv) {
		return fromEnv
	}
	const exists = options.exists ?? existsSync
	const { join, dirname } = options.platform === 'win32' ? win32 : posix
	const exe = options.platform === 'win32' ? 'orca.exe' : 'orca'
	const candidates: string[] = []
	if (options.resourcesPath) {
		candidates.push(join(options.resourcesPath, 'bin', exe))
	}
	const appDir = dirname(options.execPath)
	if (options.platform === 'darwin') {
		candidates.push(join(appDir, '..', 'Resources', 'bin', exe))
		candidates.push('/Applications/Orca.app/Contents/Resources/bin/orca')
	} else {
		candidates.push(join(appDir, 'resources', 'bin', exe))
	}
	if (options.platform === 'win32' && options.env.LOCALAPPDATA) {
		candidates.push(join(options.env.LOCALAPPDATA, 'Programs', 'orca', 'resources', 'bin', 'orca.exe'))
	}
	for (const candidate of candidates) {
		if (exists(candidate)) {
			return candidate
		}
	}
	return options.platform === 'linux' ? 'orca-ide' : 'orca'
}

type CliResponse = { ok: boolean; result: Record<string, unknown>; errorCode: string; errorMessage: string }

function readResponse(res: CommandResult): CliResponse | null {
	const json = parseJsonOutput(res.stdout) ?? parseJsonOutput(res.stderr)
	if (!json || typeof json !== 'object') {
		return null
	}
	const record = json as Record<string, unknown>
	const result =
		record.result && typeof record.result === 'object' ? (record.result as Record<string, unknown>) : {}
	const error =
		record.error && typeof record.error === 'object' ? (record.error as Record<string, unknown>) : {}
	return {
		ok: record.ok === true,
		result,
		errorCode: typeof error.code === 'string' ? error.code : '',
		errorMessage: typeof error.message === 'string' ? error.message : ''
	}
}

function failure(res: CommandResult, what: string, response: CliResponse | null): OrcaCliError {
	if (res.notFound) {
		return new OrcaCliError(
			'missing',
			"The orca command was not found. Set its path in this plugin's settings."
		)
	}
	if (res.timedOut) {
		return new OrcaCliError('timeout', `${what} timed out.`)
	}
	const detail = response?.errorMessage || res.stderr.trim().split('\n')[0] || `exit code ${res.code ?? 'unknown'}`
	return new OrcaCliError('failed', `${what} failed: ${detail}`)
}

function preferredEndpoint(raw: Record<string, unknown>): string | null {
	const endpoints = Array.isArray(raw.endpoints) ? raw.endpoints : []
	const records = endpoints.filter(
		(e): e is Record<string, unknown> => !!e && typeof e === 'object' && typeof (e as Record<string, unknown>).endpoint === 'string'
	)
	const preferred = records.find((e) => e.id === raw.preferredEndpointId) ?? records[0]
	return preferred ? String(preferred.endpoint) : null
}

export function parseEnvironments(result: Record<string, unknown>): OrcaEnvironment[] {
	const list = Array.isArray(result.environments) ? result.environments : []
	const out: OrcaEnvironment[] = []
	for (const item of list) {
		if (!item || typeof item !== 'object') {
			continue
		}
		const raw = item as Record<string, unknown>
		if (typeof raw.id !== 'string' || typeof raw.name !== 'string') {
			continue
		}
		out.push({
			id: raw.id,
			name: raw.name,
			endpoint: preferredEndpoint(raw),
			runtimeId: typeof raw.runtimeId === 'string' ? raw.runtimeId : null,
			managed:
				raw.source === 'ephemeral-vm' ||
				raw.orcadDeployment !== undefined ||
				raw.sshAccess !== undefined ||
				raw.pendingSshAccessOperation !== undefined
		})
	}
	return out
}

export function createOrcaCli(binary: string, run: CommandRunner, env: NodeJS.ProcessEnv): OrcaCli {
	const childEnv = scrubEnv(env)
	const call = (args: string[], timeoutMs: number) => run(binary, [...args, '--json'], { timeoutMs, env: childEnv })

	return {
		binary,
		async status() {
			const res = await call(['status'], 15_000)
			const response = readResponse(res)
			if (!res.ok || !response?.ok) {
				throw failure(res, 'orca status', response)
			}
			const runtime = response.result.runtime
			const runtimeId =
				runtime && typeof runtime === 'object' && typeof (runtime as Record<string, unknown>).runtimeId === 'string'
					? String((runtime as Record<string, unknown>).runtimeId)
					: null
			return { runtimeId }
		},
		async listEnvironments() {
			const res = await call(['environment', 'list'], 15_000)
			const response = readResponse(res)
			if (!res.ok || !response?.ok) {
				throw failure(res, 'orca environment list', response)
			}
			return parseEnvironments(response.result)
		},
		async mintLink(address) {
			// `--environment local` keeps this on this machine's Orca whatever the environment says.
			const res = await call(['pair', '--environment', 'local', '--address', address], 30_000)
			const response = readResponse(res)
			if (response?.ok && response.result.available === false) {
				const reason = typeof response.result.reason === 'string' ? response.result.reason : 'unknown'
				const guidance = typeof response.result.guidance === 'string' ? ` ${response.result.guidance}` : ''
				throw new OrcaCliError('unavailable', `Pairing is unavailable on this machine (${reason}).${guidance}`)
			}
			if (!res.ok || !response?.ok) {
				throw failure(res, 'orca pair', response)
			}
			const link = response.result.pairingUrl
			if (typeof link !== 'string' || !link.toLowerCase().startsWith('orca://pair?')) {
				throw new OrcaCliError('failed', 'orca pair did not return an access link.')
			}
			return link
		},
		async addEnvironment(name, link) {
			const res = await call(['environment', 'add', '--name', name, '--pairing-code', link], 60_000)
			const response = readResponse(res)
			if (res.ok && response?.ok) {
				const environment = response.result.environment
				if (environment && typeof environment === 'object') {
					const e = environment as Record<string, unknown>
					if (typeof e.id === 'string' && typeof e.name === 'string') {
						return { id: e.id, name: e.name }
					}
				}
				throw new OrcaCliError('failed', 'orca environment add returned no environment.')
			}
			const message = response?.errorMessage ?? ''
			const already = /already paired as "([^"]+)"/i.exec(message)
			if (already) {
				throw new OrcaCliError('already-paired', `This server is already saved as "${already[1]}".`, already[1])
			}
			if (/already exists/i.test(message)) {
				throw new OrcaCliError('name-taken', message)
			}
			if (response?.errorCode === 'unauthorized' || /refused this pairing code/i.test(message)) {
				throw new OrcaCliError('refused', 'The peer refused the access link; it may have been used already.')
			}
			throw failure(res, 'orca environment add', response)
		},
		async removeEnvironment(id) {
			const res = await call(['environment', 'rm', '--environment', id], 20_000)
			const response = readResponse(res)
			if (!res.ok || !response?.ok) {
				throw failure(res, 'orca environment rm', response)
			}
		}
	}
}
