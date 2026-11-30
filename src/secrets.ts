// Access links are passwords: they grant full access to an Orca. This module is the only place
// that looks inside one, and it never returns the token. `redactSecrets` scrubs any text before
// it is logged, shown or stored.
import { endpointHost, normalizeHost } from './net-util.ts'

const LINK_RE = /orca:\/\/pair\?[^\s"'<>]*/gi
const CODE_PARAM_RE = /([?&#]code=)[A-Za-z0-9_\-+/=%]+/gi
const JSON_SECRET_RE =
	/("(?:deviceToken|token|pairingUrl|pairingCode|publicKeyB64|webClientUrl|qr)"\s*:\s*)"(?:[^"\\]|\\.)*"/gi
const LONG_TOKEN_RE = /\b[A-Za-z0-9_-]{40,}\b/g
/** Tailscale auth and API keys (tskey-auth-…, tskey-api-…). */
const TAILSCALE_KEY_RE = /\btskey-[A-Za-z0-9_-]+/g
/** The token in a Tailscale login link, such as https://login.tailscale.com/a/1a2b3c4d. */
const LOGIN_LINK_RE = /(https?:\/\/[^\s/"'<>]+\/a\/)[A-Za-z0-9]+/gi

export function redactSecrets(text: string): string {
	return text
		.replace(LINK_RE, 'orca://pair?<redacted>')
		.replace(CODE_PARAM_RE, '$1<redacted>')
		.replace(JSON_SECRET_RE, '$1"<redacted>"')
		.replace(TAILSCALE_KEY_RE, 'tskey-<redacted>')
		.replace(LOGIN_LINK_RE, '$1<redacted>')
		.replace(LONG_TOKEN_RE, '<redacted>')
}

/** A short, single-line, redacted message for the panel and the log. */
export function safeMessage(text: string, max = 240): string {
	const one = redactSecrets(text).replace(/\s+/g, ' ').trim()
	return one.length > max ? `${one.slice(0, max - 1)}…` : one
}

export type LinkSummary = {
	/** The endpoint the link dials, e.g. ws://host-b.tail0000.ts.net:6768. */
	endpoint: string
	host: string
	scope: 'runtime' | 'mobile' | null
}

function decodeBase64Url(input: string): string | null {
	const normalized = input.replace(/-/g, '+').replace(/_/g, '/')
	if (!/^[A-Za-z0-9+/]*={0,2}$/.test(normalized)) {
		return null
	}
	try {
		return Buffer.from(normalized, 'base64').toString('utf8')
	} catch {
		return null
	}
}

/** What a link points at, without its token; null when it is not an Orca access link. */
export function summarizeLink(link: string): LinkSummary | null {
	if (typeof link !== 'string' || link.length > 8192) {
		return null
	}
	let url: URL
	try {
		url = new URL(link.trim())
	} catch {
		return null
	}
	if (url.protocol !== 'orca:' || url.hostname !== 'pair') {
		return null
	}
	const code = url.searchParams.get('code') ?? (url.hash ? url.hash.slice(1) : '')
	if (!code) {
		return null
	}
	const json = decodeBase64Url(code)
	if (!json) {
		return null
	}
	let offer: unknown
	try {
		offer = JSON.parse(json)
	} catch {
		return null
	}
	if (!offer || typeof offer !== 'object') {
		return null
	}
	const record = offer as Record<string, unknown>
	const endpoint = typeof record.endpoint === 'string' ? record.endpoint : null
	if (!endpoint || typeof record.deviceToken !== 'string' || record.deviceToken.length === 0) {
		return null
	}
	const host = endpointHost(endpoint)
	if (!host) {
		return null
	}
	const scope = record.scope === 'runtime' || record.scope === 'mobile' ? record.scope : null
	return { endpoint, host, scope }
}

export type LinkCheck = { ok: true; summary: LinkSummary } | { ok: false; reason: string }

/**
 * A link a peer sent is accepted only when it is an access link for another Orca (not a phone
 * link) and it dials one of that peer's own addresses.
 */
export function checkPeerLink(link: unknown, peerAddresses: readonly string[]): LinkCheck {
	if (typeof link !== 'string') {
		return { ok: false, reason: 'the peer sent no access link' }
	}
	const summary = summarizeLink(link)
	if (!summary) {
		return { ok: false, reason: 'the peer sent something that is not an Orca access link' }
	}
	if (summary.scope === 'mobile') {
		return { ok: false, reason: 'the peer sent a phone pairing link' }
	}
	const allowed = new Set(peerAddresses.map((a) => normalizeHost(a)).filter((a) => a.length > 0))
	if (!allowed.has(summary.host)) {
		return { ok: false, reason: 'the access link points at an address that is not the peer' }
	}
	return { ok: true, summary }
}
