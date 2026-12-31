# AGENTS.md — Tunnelr

Maintenance notes for agents working on this repository. Tunnelr is a global egress layer for OpenCode: outbound traffic from OpenCode to a local 9router instance goes through Cloudflare WARP or Tor, and the exit identity can be rotated on demand or when a provider rate-limits. It is app-scoped (9router's outbound proxy settings), not a system-wide proxy.

- Repository: https://github.com/Myunikon/tunnelr
- Website: https://myunikon.github.io/tunnelr/
- Source: `plugin/tunnelr/` — `core.js` (engine shared by both surfaces), `index.js` (OpenCode plugin surface), `cli.js` (standalone `tunnelr` CLI) (reference copy in `~/.config/opencode/plugins/tunnelr/`)
- Command: `/tunnelr` (alias `/network`), plugin id `tunnelr`; CLI: `tunnelr` (exit 0 ok, 1 failed, 2 bad options)

## Modes

| Mode | Mechanism | 9router outbound proxy |
|------|-----------|------------------------|
| `direct` (default) | no helper | off |
| `warp` | `wgcf` (fresh account on every rotate) + `wireproxy` HTTP proxy | `http://127.0.0.1:25344` |
| `tor` | Tor Expert Bundle 16.0.4 headless, generated torrc | `socks5h://127.0.0.1:9050` |

Routing is applied through `PATCH /api/settings` on 9router (`outboundProxyEnabled`, `outboundProxyUrl`, `outboundNoProxy`). A mode only counts as active after the exit IP is verified: `warp=on` through the Cloudflare trace, or `IsTor:true` through the Tor check API. WARP listens on HTTP 25344 and SOCKS5 25345; Tor listens on 9050 (9150 is checked as fallback).

## Code map (`core.js` + `index.js` + `cli.js`)

- `core.js` holds the whole engine in `createCore({ root, log, env })`: state load/save, helper download/verify, 9router auth/PATCH/GET, WARP/Tor start/verify/rotate, apply/rotate, liveness, status formatting and `runCommand(text, { label, plain })`. It has no OpenCode `ctx`; every function works from an explicit data root, so the plugin and the CLI share one implementation.
- `index.js` is the OpenCode plugin surface: `setup(ctx)` resolves the data root, creates the core, registers `/tunnelr` + `/network`, registers the retry hook and runs the startup self-heal. It also re-exports the pure helpers, so `import plugin from "plugin/tunnelr/index.js"` keeps working unchanged.
- `cli.js` is the standalone CLI: `parseArgs` parses `status | data | setup [warp|tor] | on [warp|tor] | rotate | off | reset [burned] | help | version`, plus `--root <dir>`, `--help`/`-h`, `--version`/`-v`. It calls `core.runCommand(..., { label: "tunnelr", plain: true })`, prints to stdout on success / stderr on failure, and exits 0/1/2. `"bin": { "tunnelr": "./cli.js" }` in `package.json` makes `npm link` / `npm install -g` expose the `tunnelr` command.
- Data root: the plugin uses `~/.config/opencode/tunnelr` when installed under `~/.config/opencode/plugins/`, otherwise the project's `.opencode` folder (`resolvePluginRoot`). The CLI uses `--root <dir>`, else `$TUNNELR_ROOT`, else `~/.config/opencode/tunnelr` (`resolveCliRoot`). Test code must only ever pass temp roots.
- `ensureHelper` downloads to a temp file, checks SHA-256 against the manifest, extracts `tar.gz` archives (binary hash checked when `binSha256` is pinned), and never downloads when `allowDownload` is false.
- 9router: login with the password from `OPENCODE_KU_9ROUTER_PASSWORD`, then `state.nineRouter.password`, then `123456`. Cookie parsed manually from `set-cookie`.
- WARP: each start removes the old `wgcf` files, registers a fresh account, generates the profile, writes `wireproxy.conf` with IPv4 DNS only, runs a config test, frees ports 25344/25345 from orphaned listeners, and spawns wireproxy detached.
- Tor: writes `torrc` (SocksPort 9050, DataDirectory, log file) and spawns `tor.exe -f torrc` detached.
- `rotateWarp` / `rotateTor`: attempt up to `MAX_ROTATE_ATTEMPTS` (4) rotations. Each candidate must verify and pass `freshExitProblem`: the same IPv4 address, the same IPv6 /64 as `before`, or an entry still in `burnedIps` is rejected. The previous exit is marked in `burnedIps` before the attempts (skipped for the heal reasons `auto-heal` / `autoload-heal`, where the same IP is accepted and nothing is burned). A successful rotation records `attempts` and `changed`; on failure the helper just started is killed, the old exit IP stays in the state file (`lastError` is set), and the next hook's auto-heal can restart the helper.
- Pure helpers exported for tests: `ipBucket`, `sameExit`, `pruneBurnedIps`, `markBurnedIps`, `isBurnedIp`, `rotationPacing`, `formatWait`, plus `plainText` (strips the Markdown the OpenCode command surface renders). Test harnesses: `plugin/tunnelr/test.mjs` runs against the real plugin with `node:child_process` mocked; `plugin/tunnelr/test-cli.mjs` runs `cli.js` in-process (mocked `node:child_process` + fetch) and as a real child process (`node cli.js status --root <dir>`) against temp roots. From the repo root: `node --experimental-test-module-mocks plugin/tunnelr/test.mjs` and `node --experimental-test-module-mocks plugin/tunnelr/test-cli.mjs`; inside `plugin/tunnelr/`: `npm test` (runs both), `npm run test:plugin`, `npm run test:cli`.
- `applyMode` / `rotate`: after a successful rotate, patch 9router to use the proxy URL for the mode.
- `portOpen` / `helperAlive`: liveness is decided by the listening port, not the stored pid.
- Commands: `status`, `data`, `rotate`, `setup`, `on`, `off`, `reset [burned]`. `/tunnelr` and `/network` share one handler. `reset [burned]` empties `burnedIps` and saves state without touching 9router, helpers, `rotations` or pacing; any other reset target fails with `unknown reset target <x> (use: burned)`.
- Retry hook: see below. Startup self-heal runs async after the plugin loads.

## Auto-rotate and self-heal

- Limit-like errors: HTTP 429 or a message matching `rate limit`, `too many requests`, `quota`, `usage limit`, `limit exceeded`, `insufficient quota/credit`. The hook rotates and sets `retry:true, delay:4000`.
- Dedupe: one rotated retry per session per 30 seconds. A second limit error inside the window gets `retry:false`. A failed rotation also spends the 30-second slot (it still returns `retry:true, delay:3000` once, fail-open).
- Serialization: hook work and startup self-heal run through one queue, so concurrent sessions cannot rotate in parallel, bypass pacing, or overwrite each other's state update.
- Auto-heal on hooked errors is attempted at most once per session per 30 seconds; a failed heal does not spin helpers on every retry.
- `loadState` merges partial or corrupt state over `defaultState()` (`mode` must be `direct|warp|tor`, nested objects must exist) so status and the hook cannot crash on bad JSON fields. `saveState` serializes writes with unique temp names, retries `rename` on Windows `EPERM`/`EACCES`/`EBUSY`, and falls back to an in-place write after 10 attempts.
- Adaptive pacing (`rotationPacing`, `ROTATION_PACING`): minimum gap since the last rotation by rotations in the trailing hour: 30 s at 3+, 1 min at 6+, 2 min at 12+, 5 min at 20+, 10 min at 30+, plus the hard ceiling of `HOURLY_ROTATION_CAP` (30) rotations/hour. Manual `/tunnelr rotate`, `/tunnelr setup` and `/tunnelr on` are not checked against pacing or the cap.
- When paced in the hook: no rotation. If the remaining wait is at most `MAX_PACED_RETRY_MS` (5 min), `retry:true, delay:<wait>` and the session's dedupe slot is pushed to the end of the wait. If longer, `retry:false`. `lastError` records `rotation paced: <reason>; next rotation in <wait>`.
- `burnedIps` is an active exclusion list, not just a log: `pruneBurnedIps` drops entries older than `BURNED_TTL_MS` (24 h) or with an invalid date, dedupes by exit bucket (IPv4 exact, IPv6 /64) keeping the newest, sorts oldest to newest and keeps the last `BURNED_IP_CAP` (200). It is pruned on load, save and every check. `reset [burned]` clears it immediately; rotation history and pacing stay unchanged.
- Proxy-like errors (502, 503, 504, ECONNREFUSED, ECONNRESET, ETIMEDOUT, socket hang up, fetch failed, or a message containing `proxy`): restart a dead helper first, then `retry:true, delay:3000` without rotating.
- Other errors: hook returns without setting a decision, so OpenCode's default policy applies.
- Auto-rotate and self-heal never download helpers (`allowDownload=false`). If a helper is missing, the hook still lets one retry through.
- `/tunnelr status` reports rotations last hour, pacing state (`ready` or `wait <time> (<reason>)`) and the active burned IP count.
- Startup self-heal: if the saved mode is not `direct` and the helper port is not listening, the plugin restarts the helper with reason `autoload-heal`.
- Hook debug lines go to `~/.config/opencode/tunnelr/network/hook-debug.log` and the plugin logs under `[tunnelr]` to stderr.

## Platform notes

The plugin and CLI are Windows-only today. They hardcode `curl.exe`, `tar.exe`, `netstat.exe`, `taskkill`, and the Windows helper URLs in the manifest and the `DEFAULT_HELPERS` fallback in `core.js`. If one changes, keep both copies of the helper list in sync.

The 9router password default in code (`123456`) is 9router's own local default, not a secret of this project. Tunnelr never stores provider API keys.

## Maintaining the two copies

`plugin/tunnelr/index.js`, `core.js`, `cli.js` and `package.json` are the source. The global copy in `~/.config/opencode/plugins/tunnelr/` is what OpenCode loads, and it must contain every file the plugin imports (`index.js` imports `./core.js`). After editing, copy all four files over, verify the SHA-256 hashes match, and restart OpenCode. `.opencode/tools/manifest.json` is the repo manifest; the runtime copy lives in `~/.config/opencode/tunnelr/tools/manifest.json`.

`.gitignore` excludes `.opencode/network/` (state, wgcf account and profile, wireproxy config and logs, tor data) and `.opencode/tools/bin/` (downloaded binaries). Never commit those.

## Verified test results

Recorded on the author's machine against 9router in 2026-12.

| Test | Result |
|------|--------|
| `/tunnelr setup warp` | OK 9.2s, exit `104.28.249.187`, `warp=on` |
| `/tunnelr rotate` (warp) | OK, new IP, `changed=true` |
| `/tunnelr setup tor` | OK 35.8s (download + extract + bootstrap), `IsTor:true`, port 9050 |
| `/tunnelr rotate` (tor) | OK, new circuit `192.42.116.109` to `192.42.116.114` |
| Model call through WARP and Tor via 9router | HTTP 200 |
| `/tunnelr off` | OK 0.3s, direct, `outboundProxyEnabled=false` |
| Auto-rotate hook with a real 429 | rotated (`reason=limit`, `changed=true`), retried, then stopped the second attempt |
| `opencode run` end-to-end through WARP | exit 0, reply OK, 62s |
| Plugin autoload in OpenCode | `loading plugin id=...tunnelr` in opencode.log, no errors |
| Self-heal: kill wireproxy, then proxy error | status reports helper not running; hook restarts helper, retries; state returns to `warp=on` and `lastError` cleared |
| Global install | plugin and state under `~/.config/opencode/`; OpenChamber hot-reloads the plugin with 0 errors |
| Plugin test harness (`plugin/tunnelr/test.mjs`, mocked `node:child_process`, Node v24.22.2) | 22 tests, 22 pass, 0 fail (exit 0) — IP /64 bucketing, burned list TTL/cap, pacing ladder and ceiling, WARP same-IP/same-/64 rejection and 4-attempt give-up, Tor same-exit rejection, hook pacing/dedupe/auto-heal/fail-open, manual rotate bypass, status output, corrupt/partial state tolerance, failed-rotation dedupe, auto-heal 30 s cooldown, concurrent save validity and rotation serialization, `reset [burned]` clears the list so a formerly burned exit is accepted again (helpers and rotations untouched). The concurrent-hooks test listens on 25344 as a wireproxy stand-in when that port is free, so it does not depend on a live helper. |
| CLI test harness (`plugin/tunnelr/test-cli.mjs`, mocked `node:child_process` + fetch, Node v24.22.2) | 12 tests, 12 pass, 0 fail (exit 0) — help/version without touching a root, plain-text status, unreachable 9router, doctor hash check, `TUNNELR_ROOT` vs `--root`, `off`, `reset [burned]` without contacting 9router, unknown command + bad option exit codes (1/2), `setup warp`, `rotate` with same-exit retry and burned list, missing-helper failure exit 1 with `lastError`, real child process `node cli.js status --root <dir>` and `TUNNELR_ROOT` |

## Honest limit

Rotation only helps for free pools tied to the egress IP. Quotas tied to an account or API key do not change when the IP changes. Observed in testing: `9router/oc/deepseek-v4.1-flash-free` often returned 429 or 502 even after rotating, while `9router/100millionseek/deepseek-v4.1-flash-free` stayed at 200 through WARP.
