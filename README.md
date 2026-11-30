# Tailnet Pair

An [Orca](https://github.com/stablyai/orca) plugin. It finds the other Orca machines on your
[Tailscale](https://tailscale.com) tailnet and pairs them with each other, in both directions,
without copying pairing links around. Each machine asks you once per new peer, unless you turn on
automatic approval.

Machines are saved by their MagicDNS name (for example `host-b.tail0000.ts.net`), so a changed
Tailscale IP does not break a pairing.

## What you get

- **A panel** listing the machines on your tailnet: whether each runs Orca, whether it is paired
  (and whether it has paired back), when it was last seen, and how long it takes to answer. Each
  peer that needs you has **Pair**, **Repair…** or **Ignore** buttons.
- **A status bar item**: `Tailnet: 2 paired`, `Tailnet: 1 to approve`, `Tailnet: 1 to repair`,
  `Tailnet: offline` when Tailscale is down. Click it to scan now.
- **Background pairing**: every minute (configurable) it scans, pairs approved peers, and notices
  saved servers whose address went stale. Nothing it does blocks Orca, and it writes its state only
  when something changed.

## Requirements

- Orca 1.4.248 or newer (desktop app) on every machine you want to pair.
- Tailscale running on each machine, with its normal network interface (not userspace
  networking). MagicDNS is recommended. Without it, peers are saved by their Tailscale IP.
- The Tailscale CLI, which Tailnet Pair finds by itself. On macOS it uses, in this order: the
  launcher the Standalone app installs at `/usr/local/bin/tailscale` (Tailscale → Settings → CLI
  integration), Homebrew's `/opt/homebrew/bin/tailscale`, or the CLI inside
  `/Applications/Tailscale.app`. It runs that one with `TAILSCALE_BE_CLI=1`, because Orca started
  from the Dock lacks the shell variables the app checks to act as the CLI rather than as the app.
- Tailnet Pair installed and enabled on each machine. A machine that runs Orca without it shows up
  as **Plugin missing**: it can still be paired by hand, but not automatically.
- Your Tailscale access rules must let your machines reach each other on the pairing port (6767 by
  default) and the Orca runtime port (6768 by default). Tailscale's default "allow all" policy does.

## Install

Install it like any Orca plugin: from a plugin catalog where it is listed, or from its Git
repository or a local folder:

```sh
orca plugin install <owner/repo | git URL | folder>
```

It runs code, so Orca asks for your approval first and lists what it is granted: a worker process
with your user's access, its own settings and storage, and desktop notifications. Install and
approve it on each machine you want to pair.

## How pairing works

Two machines, `host-a` and `host-b`, both run Tailnet Pair.

1. **Discovery.** Each machine reads `tailscale status --json`. For every trusted peer that is
   online, it checks three things, each with a short timeout:
   - whether the peer's MagicDNS name resolves on this machine to the peer's address;
   - whether the Orca runtime port answers;
   - whether Tailnet Pair answers on the pairing port (`GET /v1/hello`).
2. **Approval.** The peer appears as **Needs approval**. Press **Pair** on `host-a` to approve
   `host-b`, and on `host-b` to approve `host-a`. Approving decides who may receive an access link
   to *this* machine, so each machine approves for itself. If `host-a` asks first, `host-b` shows
   "host-a asked to pair" and a notification. Approval is separate from whether this machine has
   already saved the peer: a peer saved here before (by hand, say) can still be approved so it
   can pair back, and approving it never saves it a second time.
3. **Exchange.** `host-a` asks `host-b`'s pairing port for an access link
   (`POST /v1/pair`). `host-b` identifies the caller with `tailscale whois` on the connection's
   source address, never from anything the caller claims. It mints a link only if the caller is
   trusted and approved there, by running `orca pair --address host-b.<tailnet>.ts.net`.
   `host-a` checks the link points at `host-b`, then saves it with
   `orca environment add --name host-b --pairing-code <link>`.
4. **Both ways.** `host-b` does the same towards `host-a`. When one side gives out a link, it
   schedules its own request right away, so the second direction usually completes within seconds.

When only one side has the other saved, for example from an earlier manual pairing, both machines
show **Needs approval**. The one without the entry offers Pair as usual. The one that has it says
"Saved here as …, but host-b has not saved this machine": its Pair lets the other machine get a
link. Press Pair on both, in either order.

```
host-a                                              host-b
  | GET  /v1/hello                       -------->   | who is calling? (tailscale whois)
  | POST /v1/pair {address: host-b...}   -------->   | trusted and approved here?
  |                                                  |   orca pair --address host-b.<tailnet>.ts.net
  |  <-------- access link (inside the tailnet's encrypted tunnel)
  | orca environment add --name host-b --pairing-code <link>
  |                                    (and host-b does the same towards host-a)
```

Paired machines appear in Orca under **Settings → Remote Orca Servers**, where you use them like any
other paired server (`--environment host-b` on the CLI).

## Trust and security

An access link is a password: it grants full access to the Orca that made it, including its
terminals. Tailnet Pair is built around that.

- **Identity comes from the Tailscale control plane.** Machines are told apart by their stable
  node ID, MagicDNS name, owning user and ACL tags. The host name a device reports about itself is
  neither unique nor trustworthy, and is never used.
- **Only your tailnet.** A machine counts as a member only when its MagicDNS name sits directly
  under this tailnet's own domain. Machines shared in from another tailnet, machines of people this
  tailnet shares with, and machines whose tailnet cannot be determined all belong to someone else.
  They are never trusted unless you turn on *Include machines from other tailnets*. Mullvad exit
  nodes are ignored.
- **Only your machines, by default.** *Only machines owned by my Tailscale user* is on. Tagged
  machines belong to the tailnet rather than a user: list their tags in *Allowed tags* to trust
  them. *Allowed peers* narrows the list. A node ID listed there is trusted whoever owns it, since
  no other machine can claim it. A MagicDNS name listed there only narrows the list, and the
  ownership and tag rules still apply to it.
- **One-time approval** per new peer on each machine, unless *Approve new peers automatically* is
  on. Approving a machine trusts every program on it, and anything it forwards into the tailnet,
  such as the LAN behind a subnet router. **Ignore** stops pairing with a peer and refuses its
  requests.
- **The pairing port listens only on this machine's Tailscale addresses.** It answers only callers
  that Tailscale maps to a trusted peer. Tailscale authenticates those addresses, and a spoofed
  address cannot complete a TCP connection. Untrusted callers get a bare refusal. A caller may
  only ask for a link to one of this machine's own addresses.
- **Load is bounded before anyone is identified.** Identifying a caller runs `tailscale`. So each
  source address may send at most ten requests every ten seconds, and only eight are handled at
  once; anything beyond is refused at once. Concurrent lookups share one `tailscale` run. Each
  peer gets at most one link every five seconds and 30 an hour. A refusal for load says how long
  to wait, so the asking machine shows the peer as **Busy** rather than **Plugin missing**.
- **A decision is checked again where it matters.** Policy is applied when the request arrives,
  again after its body arrives, and again after the link is made, before it is sent. Turning
  pairing off, pressing **Ignore**, or changing who is trusted therefore wins over a request
  already in flight. Turning pairing off closes the pairing port at once, and outbound pairing
  or repair for a peer stops as soon as it is no longer approved.
- **Web browsers are refused.** A request carrying browser headers (`Origin`, `Sec-Fetch-*`), a
  `Host` other than this machine's own tailnet address, or a body that is not JSON never gets a
  link. A web page open on a trusted machine therefore cannot fetch one, even with DNS rebinding.
- **Links never leave the tailnet and are never kept.** They travel only inside Tailscale's
  encrypted tunnels and are used at once. Tailnet Pair never logs, stores or shows them, and
  redacts anything that looks like one from error messages. On first use, Orca exchanges the link
  for a token that only the receiving machine holds.

What changes on your machine:

- The first time a machine pairs, Orca's runtime starts listening on the network, as it does when
  you pair from Settings. It accepts only paired devices.
- Saved servers appear in **Settings → Remote Orca Servers**. On the other machine, the device
  this creates is named the way Orca names links made with the CLI (`CLI <date>`).
- `orca environment add` only takes the link on its command line. For the second it runs, other
  users of a shared machine could see the link in the process list. Orca has no other way to pass
  it.

## Repair

A saved server can point at an address its machine no longer has, for example a Tailscale IP from
before the machine was re-added to the tailnet.

Repair removes an environment, so it is offered only when the entry is **known** to be the peer's
server:

- Tailnet Pair saved it from that peer's own link; or
- Orca itself named it: when Tailnet Pair saves a peer's link, Orca refuses a server it already has
  and names the entry. This covers a machine re-added to the tailnet under a new node ID.

Orca's match compares the server key written in the link. It does not check that the peer holds
that key. So an approved peer could present another saved server's key and have that entry
treated as its own, even one that dials another machine. Only a peer you approved can send this
machine a link, and approval already gives it full access to this machine, so it gains nothing it
did not have. Still, before you confirm a repair, check that the entry's name and address belong
to that peer.

Other clues are only **guesses**: an address Tailnet Pair saw the peer use before, a matching
name, or the runtime id the peer reports about itself (which any peer could copy). A guess is
shown as "possibly saved as …", never allows Repair, and never stops pairing. Pairing an approved
peer lets Orca settle it: either the guess was the same server, which then shows **Needs repair**,
or it was not, and the peer is simply saved. Except for an entry Orca named for a peer's link, an
entry that dials a machine's current address belongs to that machine, whatever any other peer
reports.

A known stale entry shows **Needs repair**, with a notification at most once a day per peer.

Orca has no supported way for a plugin, or its CLI, to change a saved server's address in place.
`orca environment add` refuses a server that is already saved ("add it again under Settings >
Remote Orca Servers"). So **Repair…**, after you confirm, does the only thing the CLI allows:

1. it checks that the entry you confirmed is still there with the same endpoint, and still needs
   repair. If anything changed, it stops (confirm again);
2. it gets a fresh access link from the peer (the peer must have approved this machine);
3. for an entry tied to the peer only by its current address, it first lets Orca compare the
   peer's server key with it. If Orca says it is a different server, the entry is kept and the
   peer is saved alongside it. Orca uses up that link for the check, which leaves one extra
   `CLI <date>` device on the peer. Repair then waits out the peer's five seconds between links
   and asks for another;
4. it checks the confirmed entry once more, removes it (`orca environment rm`), and saves the new
   link under the same name.

If Repair stops before it removes anything, the panel says why and keeps the peer under those
that need you, with **Repair…** still offered.

The new entry gets a **new id**. Workspaces, projects, automations and open tabs this machine saved
under the old id lose their link to it. Repair never runs by itself. To keep that history instead,
cancel. Then, on the peer, run `orca pair --address <its MagicDNS name>`, and paste the link into
**Settings → Remote Orca Servers → Add Server** on this machine. That updates the entry in place.

A server saved by a working Tailscale IP shows as paired, with a note that it breaks if the IP
changes. Repair can move it to the MagicDNS name, with the same caveat.

## Settings

| Setting | Default | What it does |
| --- | --- | --- |
| Pair over the tailnet | on | Off stops scanning and pairing, and closes the pairing port. |
| Approve new peers automatically | off | Pair with every trusted peer without a Pair press. |
| Only machines owned by my Tailscale user | on | Trust untagged machines of your own Tailscale user. |
| Allowed tags | empty | Also trust machines with these tags, for example `tag:orca`. |
| Allowed peers | empty | When set, consider only these node IDs (`nAbC…CNTRL` or `id:<id>`, trusted whoever owns them) or MagicDNS names (which only narrow the list). Host names are never used. |
| Include machines from other tailnets | off | Consider machines shared in, machines of people this tailnet shares with, and machines whose tailnet cannot be determined. |
| Include phones and TVs | off | List and probe iOS, Android and tvOS devices too. Orca does not run on them, so by default they are left out. |
| Orca runtime port | 6768 | Port probed on each peer to see whether Orca runs there. |
| Pairing port | 6767 | Port Tailnet Pair listens on (Tailscale addresses only). Use the same on every machine. |
| Scan interval (seconds) | 60 | How often to scan in the background (15 to 3600). |
| Probe timeout (milliseconds) | 1500 | How long each probe waits (200 to 10000). |
| Prefer MagicDNS names | on | Save peers by MagicDNS name when it resolves here, else by IP. |
| Notifications | on | Notify on pairing requests, completed pairings and stale addresses. |
| Tailscale CLI path | empty | Path to `tailscale`, if it is not found automatically. On macOS, a path to `Tailscale.app` means the CLI inside it. |
| Orca CLI path | empty | Path to `orca`, if the one shipped with Orca is not found. |

## Troubleshooting

- **Tailscale is not available**: the panel shows the command Tailnet Pair ran, how it ended (exit
  code or signal) and the start of what it printed, with anything that looks like a key or token
  removed. The plugin log has the same line. Common causes:
  - *not found*: Tailscale is not installed where Tailnet Pair looks, or Orca's PATH misses it.
    Set *Tailscale CLI path*.
  - *exit code 0, it printed nothing*, on macOS: the Tailscale app started as the app rather than
    its CLI. Install the CLI from Tailscale → Settings → CLI integration, or set *Tailscale CLI
    path* to `/usr/local/bin/tailscale`.
  - *permission denied*: the configured path is not an executable you may run.
- **Plugin missing**: Orca answers there but Tailnet Pair does not. Install it on that machine,
  and check the pairing port matches.
- **Paired, This machine only**: this machine has the peer saved, but the peer has not saved this
  machine. Press Pair on the peer, and on this machine if it asks.
- **Waiting for peer**: this machine approved the peer; open Tailnet Pair on the peer and press
  Pair there.
- **Busy**: Tailnet Pair on that machine had too many requests to answer, for example while
  several machines pair at once. It is asked again on the next scan. Pairing and Repair wait the
  few seconds a busy peer asks for and try once more on their own.
- **Runs Tailnet Pair but does not trust this machine**: check the peer's trust settings (same
  Tailscale user, Allowed tags, Allowed peers).
- **Peers cannot reach this machine**: the pairing port is in use, or Tailscale runs without its
  network interface (userspace networking). Change *Pairing port* on every machine, or run
  Tailscale normally. An address that could not be bound is retried on later scans, with a
  growing delay, while the others keep serving.
- **Not trusted: not shown to be a member of this tailnet**: the peer has no MagicDNS name under
  this tailnet's domain, or the tailnet has no domain at all. That happens with some self-hosted
  control servers. Only turn on *Include machines from other tailnets* if you trust every machine
  it would admit, and narrow it with *Allowed peers*.
- **A peer shows Plugin missing although it runs Tailnet Pair**: a firewall on that machine may
  block incoming connections. On Windows and macOS, allow Orca when the system asks whether it may
  accept incoming connections. Both the pairing port and Orca's runtime port need them.
- **The orca command failed**: set *Orca CLI path* to the `orca` executable that ships with Orca.
  On Linux, the plugin falls back to `orca-ide` rather than `orca`, which there is usually the
  screen reader.
- Logs: `orca plugin logs <plugin-key>`, where the key is shown by `orca plugin list`.

## Known limits

- Orca cannot update a saved server's address in place from a plugin or the CLI; see
  [Repair](#repair).
- Both machines need Tailnet Pair. Orca alone does not serve access links to other machines.
- If you remove a paired server in Orca, Tailnet Pair pairs it again on the next scan while the
  peer stays approved. Press **Ignore** to stop that.
- Tailscale's userspace-networking mode is not supported for the pairing port.

## Development

No build step: Orca loads the TypeScript sources directly.

```sh
orca plugin validate .   # manifest and files
orca plugin test .       # unit and integration tests (Node test runner)
orca plugin check .      # renders each panel scenario in src/panel.check.ts
orca plugin types .      # typings into .orca/types, then: npx tsc -p .
```

Tests use made-up machines (`host-a` … `host-f` on `tail0000.ts.net`) and fake Tailscale and Orca
CLIs (`test/fixtures`, `src/test-helpers.ts`). Under `orca plugin test` and `orca plugin check`
(`ORCA_PLUGIN_TEST_ROOT` is set), the real worker stays inert. It never runs `tailscale`, `orca` or
the pairing port there.

Source map:

| File | Role |
| --- | --- |
| `src/worker.ts` | Background scans, pairing, repair, panel requests, status bar |
| `src/beacon.ts` | The pairing port (HTTP, Tailscale addresses only) |
| `src/probe.ts` | Port, MagicDNS and beacon probes; the beacon client |
| `src/tailscale.ts` | `tailscale status` / `whois` |
| `src/orca-cli.ts` | `orca pair`, `orca environment list/add/rm`, `orca status` |
| `src/trust.ts` | Who is trusted |
| `src/environments.ts` | Which saved server belongs to which peer, and whether it is stale |
| `src/reconcile.ts` | Each peer's status and buttons; the status bar |
| `src/state.ts` | What is remembered (approvals, ignores, requests, past addresses) |
| `src/secrets.ts` | Access-link checks and redaction |
| `src/panel.tsx` | The panel |

## License

MIT. See [LICENSE](LICENSE).
