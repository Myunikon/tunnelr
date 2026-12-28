# Tunnelr

An egress layer for OpenCode. It routes the traffic between OpenCode and a local [9router](https://github.com/decolua/9router) instance through Cloudflare WARP or Tor, and rotates the exit identity on demand or when a 9router provider starts returning rate-limit errors.

Tunnelr is a global OpenCode plugin. It changes the outbound proxy settings of 9router, not the proxy of your whole system, so only model traffic that passes through 9router is routed through the tunnel.

## How it works

```text
OpenCode  ──►  9router :20128  ──►  WARP (http://127.0.0.1:25344)  ──►  internet
                                   └►  Tor  (socks5h://127.0.0.1:9050)
```

- **WARP** is the default online mode. It runs Cloudflare WARP in userspace with `wgcf` and `wireproxy`, and rotates by registering a fresh `wgcf` identity.
- **Tor** is the fallback. It runs the Tor Expert Bundle headless on SOCKS5 port 9050, and rotates by restarting Tor for a new circuit.
- A mode is reported active only after the exit IP is verified: `warp=on` through `https://1.1.1.1/cdn-cgi/trace`, or `IsTor:true` through the Tor check API.
- When the plugin loads or a proxy-like error appears, a dead helper is restarted without downloading anything.

## Requirements

- Windows. The plugin uses `curl.exe`, `tar.exe`, `netstat.exe`, `taskkill`, and pinned Windows helper builds. Other platforms are not supported yet.
- [OpenCode](https://opencode.ai) with plugin support.
- A local 9router instance, default `http://127.0.0.1:20128`. The password is read from `OPENCODE_KU_9ROUTER_PASSWORD`, then from the plugin state, then defaults to `123456`.
- Internet access to the pinned helper URLs listed in [`.opencode/tools/manifest.json`](.opencode/tools/manifest.json).

## Install

1. Copy the plugin into the global OpenCode plugins folder:

   ```powershell
   New-Item -ItemType Directory -Force "$env:USERPROFILE\.config\opencode\plugins\tunnelr" | Out-Null
   Copy-Item plugin\tunnelr\index.js, plugin\tunnelr\package.json "$env:USERPROFILE\.config\opencode\plugins\tunnelr\"
   ```

2. Restart OpenCode so the plugin is loaded.
3. In an OpenCode session, install a helper. This downloads a pinned binary and checks its SHA-256, so only run it if you approve downloads:

   ```text
   /tunnelr setup warp
   /tunnelr status
   ```

   Use `/tunnelr setup tor` for Tor instead.

Plugin state and helpers are shared across all projects at `~/.config/opencode/tunnelr/`.

## Commands

| Command | What it does |
| --- | --- |
| `/tunnelr status` | Current mode, exit IP, rotation count for the last hour, whether the helper port is actually listening |
| `/tunnelr data` | Doctor check: helpers installed and SHA-256 OK, state file path, live 9router settings |
| `/tunnelr setup warp` | Download and verify the WARP helpers, then enable WARP |
| `/tunnelr setup tor` | Download and verify the Tor helper, then enable Tor |
| `/tunnelr on [warp\|tor]` | Turn on a mode and verify the exit IP |
| `/tunnelr rotate` | Rotate the exit identity now (new WARP identity or new Tor circuit) |
| `/tunnelr off` | Stop helpers and turn the 9router outbound proxy off |

`/network` is an alias for `/tunnelr`.

## Auto-rotate

The plugin registers a `retry` hook on OpenCode sessions:

- A provider error that looks like a rate limit (HTTP 429, or a message matching quota, usage limit, rate limit, limit exceeded) rotates the exit identity and retries once after 4 seconds.
- Auto-rotate only rotates when fewer than 30 rotations happened in the last hour. Manual `/tunnelr rotate` is not checked against this cap.
- If the same session already rotated in the last 30 seconds, the hook stops retrying. One rotated retry per request.
- For proxy-like errors (502, 503, 504, ECONNREFUSED, ETIMEDOUT, socket hang up, fetch failed) the hook restarts a dead helper without rotating, then retries after 3 seconds.
- Other errors are left to OpenCode's default policy.
- Auto-rotate never downloads helpers. If a helper is missing or unverified, the hook still allows one retry without a rotation.

Rotated IPs are recorded in `state.json` under `burnedIps` with the reason and timestamp. The list is a log, not an exclusion list: Cloudflare or Tor can hand out a previously seen address, and the plugin does not block it.

## Honest limits

- The "unlimited" part only helps for free pools that are tied to the egress IP. Quotas tied to an account or API key do not change when the IP changes.
- Rotating can hand out the same IP again, and a rotation still counts.
- The helper binaries are not bundled in this repository. They are downloaded from pinned URLs on `/tunnelr setup` or `/tunnelr on`, after you approve the download, and verified against SHA-256 hashes before use.

## Where things live

| Path | What it is |
| --- | --- |
| `plugin/tunnelr/` | Plugin source: `index.js` and `package.json`. Copy both after editing. |
| `.opencode/tools/manifest.json` | Pinned helper URLs, versions, and SHA-256 hashes. |
| `docs/` | Static website served through GitHub Pages. |
| `AGENTS.md` | Maintenance notes and test log for agents working on this repository. |

At runtime, the global install keeps state and helpers in `~/.config/opencode/tunnelr/`:

- `network/state.json`: mode, rotations, burned IPs, last verification, applied 9router proxy.
- `tools/manifest.json`: copied from the repo manifest on first setup.
- `tools/bin/`: `wireproxy.exe`, `wgcf.exe`, `tor/tor.exe`.

## License

MIT. See [LICENSE](LICENSE).
