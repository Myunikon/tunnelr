<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/brand/tunnelr-horizontal-reversed.svg">
  <img alt="Tunnelr" src="docs/assets/brand/tunnelr-horizontal.svg" width="360">
</picture>

An egress layer for OpenCode. It routes the traffic between OpenCode and a local [9router](https://github.com/decolua/9router) instance through Cloudflare WARP or Tor, and rotates the exit identity on demand or when a 9router provider starts returning rate-limit errors.

Tunnelr is a global OpenCode plugin. It changes the outbound proxy settings of 9router, not the proxy of your whole system, so only model traffic that passes through 9router is routed through the tunnel. The same engine is also shipped as a standalone `tunnelr` CLI for use outside OpenCode.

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
- Node.js for the standalone CLI (uses `util.parseArgs` and the built-in `fetch`; tested on Node v24.22.2).

## Install

1. Copy the plugin into the global OpenCode plugins folder:

   ```powershell
   New-Item -ItemType Directory -Force "$env:USERPROFILE\.config\opencode\plugins\tunnelr" | Out-Null
   Copy-Item plugin\tunnelr\index.js, plugin\tunnelr\core.js, plugin\tunnelr\cli.js, plugin\tunnelr\package.json "$env:USERPROFILE\.config\opencode\plugins\tunnelr\"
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
| `/tunnelr status` | Current mode, exit IP, rotations in the last hour, pacing state, active burned IPs, whether the helper port is actually listening |
| `/tunnelr data` | Doctor check: helpers installed and SHA-256 OK, state file path, live 9router settings |
| `/tunnelr setup warp` | Download and verify the WARP helpers, then enable WARP |
| `/tunnelr setup tor` | Download and verify the Tor helper, then enable Tor |
| `/tunnelr on [warp\|tor]` | Turn on a mode and verify the exit IP |
| `/tunnelr rotate` | Rotate the exit identity now (new WARP identity or new Tor circuit) |
| `/tunnelr off` | Stop helpers and turn the 9router outbound proxy off |
| `/tunnelr reset [burned]` | Clear the burned IP list so previously rejected exits can be used again; rotation history and pacing are unchanged |

`/network` is an alias for `/tunnelr`.

## CLI

The same commands work from a terminal, outside OpenCode, through `plugin/tunnelr/cli.js`. It uses the same data root as the global plugin (`~/.config/opencode/tunnelr`), so state and helpers are shared:

```powershell
node plugin\tunnelr\cli.js status
node plugin\tunnelr\cli.js setup warp
node plugin\tunnelr\cli.js rotate
node plugin\tunnelr\cli.js off
```

To get a `tunnelr` command, run `npm link` inside `plugin/tunnelr/` (or install it with `npm install -g`):

```powershell
tunnelr status
tunnelr setup tor
tunnelr on warp
tunnelr rotate
tunnelr off
tunnelr reset
```

| Command | What it does |
| --- | --- |
| `tunnelr [status]` | Same report as `/tunnelr status`, printed as plain text |
| `tunnelr data` | Doctor check: helpers installed and SHA-256 OK, state file path, live 9router settings |
| `tunnelr setup [warp\|tor]` | Download and verify helpers, then enable a mode (default `warp`) |
| `tunnelr on [warp\|tor]` | Turn on a mode and verify the exit IP |
| `tunnelr rotate` | Rotate the exit identity now (new WARP identity or new Tor circuit) |
| `tunnelr off` | Stop helpers and turn the 9router outbound proxy off |
| `tunnelr reset [burned]` | Clear the burned IP list so previously rejected exits can be used again; rotation history and pacing are unchanged |
| `tunnelr help`, `tunnelr version` | Usage text or version |

Exit codes: `0` on success, `1` when the command failed, `2` for invalid options. `--root <dir>` or `TUNNELR_ROOT` selects a different data root instead of `~/.config/opencode/tunnelr`. The 9router password comes from `OPENCODE_KU_9ROUTER_PASSWORD`, then the state file, then `123456`.

## Auto-rotate

The plugin registers a `retry` hook on OpenCode sessions:

- A provider error that looks like a rate limit (HTTP 429, or a message matching quota, usage limit, rate limit, limit exceeded) rotates the exit identity and retries once after 4 seconds.
- Every rotation must verify a fresh exit. A candidate is rejected when it is the same IPv4 address, or in the same IPv6 /64, as the exit it replaces, or when it is still in the active burned list. The plugin tries up to 4 candidates. If none is fresh, the rotation fails, the last candidate helper is stopped, the old exit stays in the state file, and the request still gets one retry after 3 seconds (fail-open).
- Before rotating, the previous exit is added to `burnedIps` in `state.json` (IPv4 exact, IPv6 grouped by /64). Entries expire after 24 hours and the list keeps at most 200 entries, newest first. `/tunnelr reset` or `tunnelr reset` clears the active entries immediately; the rotation history and pacing counters are left untouched.
- Auto-rotate is paced instead of running at a fixed rate. The minimum gap since the last rotation depends on the number of rotations in the trailing hour: 30 seconds at 3 or more, 1 minute at 6 or more, 2 minutes at 12 or more, 5 minutes at 20 or more, 10 minutes at 30 or more, with a hard ceiling of 30 rotations per hour. Manual `/tunnelr rotate` is not checked against pacing or the cap.
- When rotation is paced, the hook does not rotate. If the remaining wait is 5 minutes or less it retries once after that wait; if it is longer, it stops retrying. `lastError` records the reason and the wait.
- If the same session already tried a rotation (succeeded or failed) in the last 30 seconds, the hook stops retrying. One rotated retry per request.
- Hook work is serialized, so concurrent sessions cannot rotate in parallel or bypass pacing. For proxy-like errors (502, 503, 504, ECONNREFUSED, ETIMEDOUT, socket hang up, fetch failed) the hook restarts a dead helper without rotating, then retries after 3 seconds; a failing self-heal is retried at most once per session per 30 seconds.
- Other errors are left to OpenCode's default policy.
- Auto-rotate never downloads helpers. If a helper is missing or unverified, the hook still allows one retry without a rotation.

## Honest limits

- The "unlimited" part only helps for free pools that are tied to the egress IP. Quotas tied to an account or API key do not change when the IP changes.
- Rotation can still fail to find a fresh exit. After 4 rejected candidates the rotation fails, the old exit stays active, and the attempt still counts. Burned entries expire after 24 hours, so an address can be accepted again later.
- The helper binaries are not bundled in this repository. They are downloaded from pinned URLs on `/tunnelr setup` or `/tunnelr on`, after you approve the download, and verified against SHA-256 hashes before use.

## Where things live

| Path | What it is |
| --- | --- |
| `plugin/tunnelr/` | Plugin and CLI source: `index.js` (OpenCode plugin surface), `core.js` (shared engine), `cli.js` (standalone CLI), `package.json`. Copy `index.js`, `core.js`, `cli.js` and `package.json` after editing. |
| `.opencode/tools/manifest.json` | Pinned helper URLs, versions, and SHA-256 hashes. |
| `docs/` | Static website served through GitHub Pages. |
| `AGENTS.md` | Maintenance notes and test log for agents working on this repository. |

At runtime, the global install keeps state and helpers in `~/.config/opencode/tunnelr/`:

- `network/state.json`: mode, rotations, burned IPs, last verification, applied 9router proxy.
- `tools/manifest.json`: copied from the repo manifest on first setup.
- `tools/bin/`: `wireproxy.exe`, `wgcf.exe`, `tor/tor.exe`.

## License

MIT. See [LICENSE](LICENSE).
