// Runs a CLI without a shell and reports what happened. It never returns or logs the arguments:
// Node's own error message repeats the whole command line, and `orca environment add` carries an
// access link there.
import { execFile } from 'node:child_process'

export type CommandResult = {
	/** Exit code 0. */
	ok: boolean
	/** Exit code, or null when the process did not start or was killed. */
	code: number | null
	stdout: string
	stderr: string
	timedOut: boolean
	/** The executable does not exist (ENOENT) or cannot be run (EACCES). */
	notFound: boolean
}

export type CommandOptions = {
	timeoutMs: number
	env?: NodeJS.ProcessEnv
	maxBuffer?: number
}

export type CommandRunner = (
	file: string,
	args: readonly string[],
	options: CommandOptions
) => Promise<CommandResult>

export const runCommand: CommandRunner = (file, args, options) =>
	new Promise<CommandResult>((resolve) => {
		try {
			execFile(
				file,
				args,
				{
					timeout: options.timeoutMs,
					maxBuffer: options.maxBuffer ?? 4 * 1024 * 1024,
					windowsHide: true,
					encoding: 'utf8',
					...(options.env ? { env: options.env } : {})
				},
				(error, stdout, stderr) => {
					if (!error) {
						resolve({ ok: true, code: 0, stdout, stderr, timedOut: false, notFound: false })
						return
					}
					const errno = typeof error.code === 'string' ? error.code : null
					resolve({
						ok: false,
						code: typeof error.code === 'number' ? error.code : null,
						stdout: stdout ?? '',
						stderr: stderr ?? '',
						timedOut: error.killed === true && errno === null,
						notFound: errno === 'ENOENT' || errno === 'EACCES' || errno === 'ENOTDIR'
					})
				}
			)
		} catch {
			// execFile throws synchronously for some invalid arguments; never echo them.
			resolve({ ok: false, code: null, stdout: '', stderr: '', timedOut: false, notFound: true })
		}
	})

/** The first JSON object in a CLI's output, or null. */
export function parseJsonOutput(text: string): unknown {
	const trimmed = text.trim()
	if (!trimmed) {
		return null
	}
	try {
		return JSON.parse(trimmed)
	} catch {
		const start = trimmed.indexOf('{')
		const end = trimmed.lastIndexOf('}')
		if (start === -1 || end <= start) {
			return null
		}
		try {
			return JSON.parse(trimmed.slice(start, end + 1))
		} catch {
			return null
		}
	}
}
