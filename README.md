# Tunnelr

A global egress layer for OpenCode. It routes your agent's outbound traffic through Cloudflare WARP or Tor, and rotates the exit identity on demand or when an IP gets rate limited.

## What it does

Tunnelr sits between OpenCode and the internet. Requests leave through a WARP tunnel (primary) or a Tor circuit (fallback), so the egress IP is not your home IP. When an IP gets burned or rate limited, Tunnelr rotates to a fresh one.

- **WARP** is the default mode. Fast, and it gives you a Cloudflare exit IP.
- **Tor** is the fallback. A new circuit on each rotate, slower but harder to pin down.
- Rotation is capped at **30 per hour**. Old IPs are recorded as burned so they are not reused.

## Commands

| Command | What it does |
| --- | --- |
| `/tunnelr status` | Current mode, exit IP, rotation count |
| `/tunnelr data` | Doctor check: helpers installed, SHA-256 OK, state, 9router live status |
| `/tunnelr setup warp` | Install the WARP helper (pinned download + SHA-256 verify), then enable it |
| `/tunnelr setup tor` | Install the Tor helper (pinned download + SHA-256 verify), then enable it |
| `/tunnelr on [warp\|tor]` | Turn on a mode |
| `/tunnelr rotate` | Rotate the egress identity (new WARP IP or new Tor circuit) |
| `/tunnelr off` | Go back to a direct connection |

`/network` is an alias for `/tunnelr`.

## Setup

Helpers are not bundled in the repo. On first setup, Tunnelr downloads them from pinned URLs and verifies each file with SHA-256. This needs your explicit approval, because it downloads binaries.

```text
/tunnelr setup warp    # or /tunnelr setup tor
/tunnelr on warp
/tunnelr status        # confirm warp=on and a fresh exit IP
```

## Where things live

- State: `~/.config/opencode/tunnelr/` (mode, rotations, burned IPs)
- Helper binaries: `~/.config/opencode/tunnelr/tools/bin/` (wireproxy, wgcf, tor)
- Plugin: installed globally at `~/.config/opencode/plugins/tunnelr/`

## Notes

- Auto-rotate never downloads helpers on its own. Downloads happen only on an explicit `/tunnelr setup` or `/tunnelr on`.
- Each helper download is pinned to a URL and checked against a SHA-256 hash before it runs.
- The 9router proxy is toggled with the mode, so `outboundProxyEnabled` follows whatever mode is active.