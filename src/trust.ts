// Who this machine is willing to pair with. A peer must pass these rules before it is probed,
// shown as pairable, or handed an access link; approval (or autoApprove) comes on top.
//
// Identity comes only from what the Tailscale control plane assigns: the stable node id, the
// MagicDNS name, the owning user and ACL tags. The host name a device reports about itself is
// neither unique nor trustworthy and is never used.
import type { PeerSelector, PluginConfig } from './config.ts'
import { selectorText } from './config.ts'
import type { Membership, TailnetNode } from './tailscale.ts'

export type TrustDecision = { trusted: boolean; reason: string }

export type TrustRules = Pick<PluginConfig, 'requireSameUser' | 'allowedTags' | 'allowedPeers' | 'allowSharedNodes'>

const FOREIGN_REASON: Record<Exclude<Membership, 'member'>, string> = {
	'shared-in': 'shared in from another tailnet',
	sharee: 'a machine of someone this tailnet shares with',
	unknown: 'not shown to be a member of this tailnet'
}

/** Which selector picks this node: `id` (by stable node id), `name` (by MagicDNS name), or none. */
export function selectorMatch(node: TailnetNode, selectors: readonly PeerSelector[]): 'id' | 'name' | null {
	let byName = false
	for (const selector of selectors) {
		if (selector.kind === 'id') {
			if (selector.value === node.id) {
				return 'id'
			}
		} else if (selector.kind === 'fqdn') {
			byName ||= node.dnsName !== null && node.dnsName === selector.value
		} else {
			// A bare label is only unambiguous inside this tailnet's own namespace.
			byName ||=
				node.membership === 'member' && node.dnsName !== null && node.dnsName.split('.')[0] === selector.value
		}
	}
	return byName ? 'name' : null
}

export function decideTrust(node: TailnetNode, self: TailnetNode | null, rules: TrustRules): TrustDecision {
	if (self && node.id === self.id) {
		return { trusted: false, reason: 'this machine' }
	}
	if (node.mullvad) {
		return { trusted: false, reason: 'Mullvad exit node' }
	}
	const foreign = node.membership !== 'member'
	if (foreign && !rules.allowSharedNodes) {
		return { trusted: false, reason: FOREIGN_REASON[node.membership as Exclude<Membership, 'member'>] }
	}
	if (rules.allowedPeers.length > 0) {
		const match = selectorMatch(node, rules.allowedPeers)
		if (!match) {
			return { trusted: false, reason: 'not in Allowed peers' }
		}
		if (match === 'id') {
			// A stable node id cannot be claimed by another machine: it vouches on its own.
			const listed = rules.allowedPeers.find((s) => s.kind === 'id' && s.value === node.id)
			return { trusted: true, reason: `listed by node id (${listed ? selectorText(listed) : node.id})` }
		}
		// Listed by name: that only narrows the candidates; ownership and tags still decide.
	}
	if (!rules.requireSameUser) {
		return { trusted: true, reason: foreign ? 'shared machine (allowed)' : 'member of this tailnet' }
	}
	const taggedMatch = node.tags.find((tag) => rules.allowedTags.includes(tag))
	if (taggedMatch) {
		return { trusted: true, reason: `tagged ${taggedMatch}` }
	}
	// Tagged machines all share one pseudo-user, so equal user ids only count between untagged ones.
	const selfTagged = (self?.tags.length ?? 0) > 0
	if (self && !selfTagged && node.tags.length === 0 && node.userId !== null && node.userId === self.userId) {
		return { trusted: true, reason: 'owned by your Tailscale user' }
	}
	if (node.tags.length > 0) {
		return { trusted: false, reason: `tagged ${node.tags.join(', ')}; not in Allowed tags` }
	}
	return { trusted: false, reason: 'owned by another Tailscale user' }
}
