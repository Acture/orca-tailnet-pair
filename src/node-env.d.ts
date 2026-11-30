// The few Node APIs this plugin uses, typed by hand: a plugin ships no node_modules, so
// @types/node is not available. Orca runs the worker on Node, where all of these exist.

declare namespace NodeJS {
	type Platform =
		| 'aix'
		| 'android'
		| 'cygwin'
		| 'darwin'
		| 'freebsd'
		| 'haiku'
		| 'linux'
		| 'netbsd'
		| 'openbsd'
		| 'sunos'
		| 'win32'
	type ProcessEnv = Record<string, string | undefined>
}

declare const process: {
	readonly platform: NodeJS.Platform
	readonly pid: number
	readonly execPath: string
	readonly env: NodeJS.ProcessEnv
	/** Set by Electron in Orca's processes; undefined under plain Node. */
	readonly resourcesPath?: string
}

declare function setImmediate(handler: () => void): unknown

interface Buffer extends Uint8Array {
	toString(encoding?: 'utf8' | 'base64' | 'base64url'): string
}

declare const Buffer: {
	from(data: string, encoding?: 'utf8' | 'base64' | 'base64url'): Buffer
	from(data: Uint8Array): Buffer
	byteLength(data: string, encoding?: 'utf8'): number
}

declare module 'node:child_process' {
	export type ExecFileOptions = {
		cwd?: string
		env?: NodeJS.ProcessEnv
		timeout?: number
		maxBuffer?: number
		windowsHide?: boolean
		encoding?: 'utf8'
	}
	export type ExecFileException = Error & {
		code?: number | string | null
		killed?: boolean
		signal?: string | null
	}
	export function execFile(
		file: string,
		args: readonly string[],
		options: ExecFileOptions,
		callback: (error: ExecFileException | null, stdout: string, stderr: string) => void
	): { pid?: number; kill(signal?: string): boolean }
}

declare module 'node:net' {
	export type SocketError = Error & { code?: string }
	export interface Socket {
		readonly remoteAddress?: string
		readonly localAddress?: string
		setTimeout(ms: number, callback?: () => void): this
		setNoDelay(noDelay?: boolean): this
		destroy(error?: Error): this
		end(): this
		on(event: 'connect' | 'timeout' | 'close' | 'end', listener: () => void): this
		on(event: 'error', listener: (error: SocketError) => void): this
		once(event: 'connect' | 'timeout' | 'close' | 'end', listener: () => void): this
		once(event: 'error', listener: (error: SocketError) => void): this
	}
	export function connect(options: { host: string; port: number; family?: number }): Socket
	export function isIP(input: string): number
	export function isIPv4(input: string): boolean
	export function isIPv6(input: string): boolean
}

declare module 'node:http' {
	import type { Socket } from 'node:net'
	export type IncomingHttpHeaders = Record<string, string | string[] | undefined>
	export interface IncomingMessage {
		readonly method?: string
		readonly url?: string
		readonly headers: IncomingHttpHeaders
		readonly statusCode?: number
		readonly socket: Socket
		setEncoding(encoding: 'utf8'): this
		resume(): this
		destroy(error?: Error): this
		on(event: 'data', listener: (chunk: string | Uint8Array) => void): this
		on(event: 'end' | 'close' | 'aborted', listener: () => void): this
		on(event: 'error', listener: (error: Error) => void): this
	}
	export interface ServerResponse {
		statusCode: number
		readonly headersSent: boolean
		setHeader(name: string, value: string | number): this
		writeHead(statusCode: number, headers?: Record<string, string | number>): this
		end(data?: string): this
		on(event: 'close' | 'finish', listener: () => void): this
	}
	export interface Server {
		requestTimeout: number
		headersTimeout: number
		keepAliveTimeout: number
		maxHeadersCount: number | null
		maxConnections: number
		listen(options: { host: string; port: number; exclusive?: boolean }, callback?: () => void): this
		close(callback?: (error?: Error) => void): this
		closeAllConnections?(): void
		address(): { address: string; family: string; port: number } | string | null
		on(event: 'error', listener: (error: Error & { code?: string }) => void): this
		on(event: 'listening' | 'close', listener: () => void): this
		once(event: 'error', listener: (error: Error & { code?: string }) => void): this
		once(event: 'listening' | 'close', listener: () => void): this
		removeListener(event: string, listener: (...args: never[]) => void): this
	}
	export function createServer(
		listener: (request: IncomingMessage, response: ServerResponse) => void
	): Server
	export interface ClientRequest {
		setTimeout(ms: number, callback?: () => void): this
		destroy(error?: Error): this
		flushHeaders(): void
		write(chunk: string): boolean
		end(data?: string): this
		on(event: 'response', listener: (response: IncomingMessage) => void): this
		on(event: 'error', listener: (error: Error & { code?: string }) => void): this
		on(event: 'timeout' | 'close', listener: () => void): this
	}
	export function request(options: {
		host: string
		port: number
		path: string
		method: 'GET' | 'POST'
		headers?: Record<string, string | number>
		timeout?: number
		agent?: false
		family?: number
	}): ClientRequest
}

declare module 'node:dns' {
	export const promises: {
		lookup(
			hostname: string,
			options: { all: true; family?: number }
		): Promise<{ address: string; family: number }[]>
	}
}

declare module 'node:fs' {
	export function existsSync(p: string): boolean
	export function readFileSync(p: string, encoding: 'utf8'): string
}

declare module 'node:os' {
	export function homedir(): string
	export function hostname(): string
	export function userInfo(): { username: string; homedir: string }
}

declare module 'node:path' {
	export function join(...paths: string[]): string
	export function dirname(p: string): string
	export function resolve(...paths: string[]): string
	export const win32: { join(...paths: string[]): string; dirname(p: string): string }
	export const posix: { join(...paths: string[]): string; dirname(p: string): string }
}

declare module 'node:url' {
	export function fileURLToPath(url: string): string
}
