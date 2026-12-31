// Tunnelr — global "unlimited" egress layer for OpenCode: WARP primary, Tor
// fallback, auto-rotate on limit, self-heal on dead helpers.
//
// Modes: direct (default) | warp (Cloudflare WARP userspace via wireproxy+wgcf) | tor.
// Routing lever: the local 9router instance's own outbound proxy settings, so only
// model traffic routed through 9router (i.e. OpenCode's provider calls) is affected —
// not the whole system. Fail-closed: a mode is only reported active after the exit IP
// is verified through the local proxy.
//
// Auto-rotate: on a rate-limit-ish provider failure the retry hook rotates the WARP
// identity (max 1 retry per request, adaptive pacing with a 30 rotations/hour
// ceiling). Every rotation must verify a fresh exit IP; the previous exit is kept
// in an active burned list (24h TTL, 200 entries) and rejected if handed back.
// Helpers are NOT bundled; they are downloaded pinned + SHA-256 verified, and only
// on explicit user action (/tunnelr setup|on) — auto-rotate never downloads them.

import { spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { openSync, closeSync } from "node:fs";
import { readFile, writeFile, mkdir, rm, stat, rename } from "node:fs/promises";
import path from "node:path";
import net from "node:net";
import os from "node:os";
import { fileURLToPath } from "node:url";

const HOURLY_ROTATION_CAP = 30;
const ROTATION_WINDOW_MS = 60 * 60 * 1000;
const MAX_ROTATE_ATTEMPTS = 4;
const BURNED_TTL_MS = 24 * 60 * 60 * 1000;
const BURNED_IP_CAP = 200;
const MAX_PACED_RETRY_MS = 5 * 60 * 1000;
const LIMIT_RE = /(rate.?limit|too many requests|quota|usage limit|limit exceeded|insufficient.*(quota|credit)|429)/i;
// Adaptive auto-rotate pacing: minimum gap since the last rotation, based on how
// many rotations happened in the trailing hour. The 30/hour ceiling is still the
// hard limit; below it the gap grows gradually instead of a single flat cap.
const ROTATION_PACING = [
  { at: 30, gapMs: 10 * 60 * 1000 },
  { at: 20, gapMs: 5 * 60 * 1000 },
  { at: 12, gapMs: 2 * 60 * 1000 },
  { at: 6, gapMs: 60 * 1000 },
  { at: 3, gapMs: 30 * 1000 },
];
const HEAL_REASONS = new Set(["auto-heal", "autoload-heal"]);

const DEFAULT_HELPERS = {
  wireproxy: {
    version: "v1.1.3",
    url: "https://github.com/octeep/wireproxy/releases/download/v1.1.3/wireproxy_windows_amd64.tar.gz",
    sha256: "bce041ea9fe0f8a3351301dcbe29cdf6a523bb25cf9c62f17ebb5699a8051d0f",
    binSha256: "b176b561fd8bf15d828fcab484cfd5b4fb941cb9f61807901ca64b955af27e1f",
    bin: "wireproxy.exe",
    archive: "tar.gz",
  },
  wgcf: {
    version: "v2.3.1",
    url: "https://github.com/ViRb3/wgcf/releases/download/v2.3.1/wgcf_2.3.1_windows_amd64.exe",
    sha256: "e222fd9443d7cb3264d825a3e86967797fc9c938507c5d93e3cc21e4aed11dcc",
    bin: "wgcf.exe",
    archive: "none",
  },
  tor: {
    version: "16.0.4 (expert bundle)",
    url: "https://dist.torproject.org/torbrowser/16.0.4/tor-expert-bundle-windows-x86_64-16.0.4.tar.gz",
    sha256: "a604c095282582fb7a466a47c945715f0ea148cbe8bbfe71a070970c702dbbd9",
    binSha256: "67a4e82af0ff88e04d0cda06d185ce9f140001f182d485295f6e0442925abf43",
    bin: "tor/tor.exe",
    archive: "tar.gz",
  },
};

function defaultState() {
  return {
    mode: "direct",
    nineRouter: { baseUrl: "http://127.0.0.1:20128", password: "" },
    warp: { pid: null, ip: null, rotatedAt: null },
    tor: { pid: null, ip: null, rotatedAt: null },
    rotations: [],
    burnedIps: [],
    lastVerify: null,
    lastError: null,
    appliedProxy: null,
  };
}

// ---- exit identity helpers (pure, exported for tests) -------------------
function expandIPv6(input) {
  let ip = String(input || "").toLowerCase().replace(/^\[|\]$/g, "");
  const zone = ip.indexOf("%");
  if (zone !== -1) ip = ip.slice(0, zone);
  const embedded = ip.match(/^(.*:)(\d+\.\d+\.\d+\.\d+)$/);
  if (embedded) {
    const o = embedded[2].split(".").map(Number);
    if (o.length !== 4 || o.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
    ip = embedded[1] + ((o[0] << 8) | o[1]).toString(16) + ":" + ((o[2] << 8) | o[3]).toString(16);
  }
  const halves = ip.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(":") : [];
  if (halves.length === 1 ? head.length !== 8 : head.length + tail.length > 8) return null;
  const groups = halves.length === 2
    ? [...head, ...Array(8 - head.length - tail.length).fill("0"), ...tail]
    : head;
  if (groups.length !== 8 || groups.some((g) => !/^[0-9a-f]{1,4}$/.test(g))) return null;
  return groups.map((g) => g.padStart(4, "0"));
}

// Exit identity key: IPv4 is exact, IPv6 is grouped by /64 because Cloudflare
// WARP and Tor can hand out a different address inside the same routed prefix.
export function ipBucket(ip) {
  const raw = String(ip || "").trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (!raw) return "";
  if (net.isIPv4(raw)) return "v4:" + raw;
  if (net.isIPv6(raw)) {
    const g = expandIPv6(raw);
    if (!g) return "raw:" + raw;
    if (g.slice(0, 5).every((x) => x === "0000") && g[5] === "ffff") {
      const hi = parseInt(g[6], 16), lo = parseInt(g[7], 16);
      return "v4:" + [hi >> 8, hi & 255, lo >> 8, lo & 255].join(".");
    }
    return "v6:" + g.slice(0, 4).join(":") + "::/64";
  }
  return "raw:" + raw;
}

export function sameExit(a, b) {
  const ka = ipBucket(a);
  return !!ka && ka === ipBucket(b);
}

export function pruneBurnedIps(burnedIps, now = Date.now()) {
  const byKey = new Map();
  for (const entry of Array.isArray(burnedIps) ? burnedIps : []) {
    if (!entry || !entry.ip) continue;
    const at = Date.parse(entry.at);
    if (!Number.isFinite(at) || now - at > BURNED_TTL_MS) continue;
    const key = ipBucket(entry.ip);
    const prev = byKey.get(key);
    if (!prev || prev.at < at) byKey.set(key, { ip: String(entry.ip), at, reason: entry.reason || "" });
  }
  return [...byKey.values()]
    .sort((a, b) => a.at - b.at)
    .slice(-BURNED_IP_CAP)
    .map((e) => ({ ip: e.ip, at: new Date(e.at).toISOString(), reason: e.reason }));
}

export function markBurnedIps(burnedIps, ip, reason = "", now = Date.now()) {
  const active = pruneBurnedIps(burnedIps, now);
  if (!ip) return active;
  const key = ipBucket(ip);
  const rest = active.filter((e) => ipBucket(e.ip) !== key);
  rest.push({ ip: String(ip), at: new Date(now).toISOString(), reason: reason || "" });
  return rest.slice(-BURNED_IP_CAP);
}

export function isBurnedIp(ip, burnedIps, now = Date.now()) {
  const key = ipBucket(ip);
  if (!key) return false;
  return pruneBurnedIps(burnedIps, now).some((e) => ipBucket(e.ip) === key);
}

export function rotationPacing(rotations, now = Date.now()) {
  const hourAgo = now - ROTATION_WINDOW_MS;
  const recent = (Array.isArray(rotations) ? rotations : [])
    .map((r) => ({ t: Date.parse(r && r.at) }))
    .filter((r) => Number.isFinite(r.t) && r.t > hourAgo && r.t <= now + 60_000)
    .sort((a, b) => a.t - b.t);
  const countLastHour = recent.length;
  const lastAt = countLastHour ? recent[countLastHour - 1].t : 0;
  const step = ROTATION_PACING.find((p) => countLastHour >= p.at) || null;
  const gapMs = step ? step.gapMs : 0;
  let waitMs = gapMs && lastAt ? Math.max(0, lastAt + gapMs - now) : 0;
  let reason = gapMs ? "cooldown after " + countLastHour + " rotations/hour" : null;
  if (countLastHour >= HOURLY_ROTATION_CAP) {
    const capWait = Math.max(0, recent[0].t + ROTATION_WINDOW_MS - now);
    if (capWait >= waitMs) {
      waitMs = capWait;
      reason = "hourly cap " + HOURLY_ROTATION_CAP + "/hour";
    }
  }
  return {
    allowed: waitMs === 0,
    waitMs,
    countLastHour,
    gapMs,
    lastAt: lastAt || null,
    reason: waitMs > 0 ? reason : null,
  };
}

export function formatWait(ms) {
  const sec = Math.max(1, Math.ceil(ms / 1000));
  if (sec < 60) return sec + "s";
  const min = Math.floor(sec / 60);
  const rem = sec % 60;
  return min + "m" + (rem ? " " + rem + "s" : "");
}

export default {
  id: "tunnelr",
  async setup(ctx) {
    // Data root: a shared global folder when the plugin lives in the global
    // OpenCode plugins dir (~/.config/opencode/plugins/); otherwise the current
    // project's .opencode folder. This makes WARP/Tor setup + state shared
    // across every project once installed globally.
    const here = path.dirname(fileURLToPath(import.meta.url)).replace(/\\/g, "/");
    const isGlobalInstall = /\/\.config\/opencode\/plugins\//.test(here);
    const root = isGlobalInstall
      ? path.join(os.homedir(), ".config", "opencode", "tunnelr")
      : path.join(ctx.location.directory, ".opencode");
    const netDir = path.join(root, "network");
    const binDir = path.join(root, "tools", "bin");
    const manifestPath = path.join(root, "tools", "manifest.json");
    const statePath = path.join(netDir, "state.json");
    await mkdir(netDir, { recursive: true });
    await mkdir(binDir, { recursive: true });

    const log = (...a) => console.error("[tunnelr]", ...a);

    let saveSeq = 0;
    let saveQueue = Promise.resolve();
    const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
    async function loadState() {
      for (let attempt = 1; ; attempt++) {
        try {
          await saveQueue; // wait for this instance's pending writes so we never read mid-swap
          const raw = await readFile(statePath, "utf8");
          const saved = JSON.parse(raw);
          const base = defaultState();
          const s = { ...base, ...(saved && typeof saved === "object" ? saved : {}) };
          // Merge nested objects over the defaults so a partial or corrupt state
          // file cannot crash status or the retry hook (e.g. "warp": null).
          s.mode = ["direct", "warp", "tor"].includes(s.mode) ? s.mode : "direct";
          s.nineRouter = { ...base.nineRouter, ...(s.nineRouter && typeof s.nineRouter === "object" ? s.nineRouter : {}) };
          s.warp = { ...base.warp, ...(s.warp && typeof s.warp === "object" ? s.warp : {}) };
          s.tor = { ...base.tor, ...(s.tor && typeof s.tor === "object" ? s.tor : {}) };
          if (!Number.isInteger(s.tor.port) || s.tor.port < 1 || s.tor.port > 65535) s.tor.port = null;
          s.burnedIps = pruneBurnedIps(s.burnedIps);
          if (!Array.isArray(s.rotations)) s.rotations = [];
          return s;
        } catch (e) {
          if (e && e.code === "ENOENT") return defaultState();
          // A read can collide with another process's save or an in-place fallback
          // write; retry briefly before treating the state as missing/corrupt.
          if (attempt < 3) { await sleep(20); continue; }
          return defaultState();
        }
      }
    }
    function saveState(s) {
      s.burnedIps = pruneBurnedIps(s.burnedIps);
      if (Array.isArray(s.rotations) && s.rotations.length > 500) s.rotations = s.rotations.slice(-500);
      const payload = JSON.stringify(s, null, 2);
      const tmp = statePath + "." + process.pid + "." + (++saveSeq) + "." + randomUUID() + ".tmp";
      // One write/rename at a time with a unique temp name, so concurrent hooks
      // or commands never interleave into state.json or rename each other's temp file.
      const write = saveQueue.then(async () => {
        try {
          await writeFile(tmp, payload, "utf8");
          // Windows refuses to replace state.json while another handle is reading
          // it (EPERM/EACCES/EBUSY), e.g. another OpenCode process. Retry briefly,
          // then fall back to an in-place write so the save is not lost.
          for (let attempt = 1; ; attempt++) {
            try {
              await rename(tmp, statePath); // atomic swap: readers never see a half-written state
              return;
            } catch (e) {
              const transient = !!e && ["EPERM", "EACCES", "EBUSY"].includes(e.code);
              if (!transient) throw e;
              if (attempt >= 10) {
                await writeFile(statePath, payload, "utf8");
                await rm(tmp, { force: true }).catch(() => {});
                return;
              }
              await sleep(15 * attempt);
            }
          }
        } catch (e) {
          await rm(tmp, { force: true }).catch(() => {});
          throw e;
        }
      });
      saveQueue = write.catch(() => {});
      return write;
    }

    async function helpers() {
      try {
        const m = JSON.parse(await readFile(manifestPath, "utf8"));
        if (m && m.helpers) return m.helpers;
      } catch {}
      return DEFAULT_HELPERS;
    }

    // ---- small process / http helpers ------------------------------------
    function run(exe, args, opts = {}) {
      return spawnSync(exe, args, { encoding: "utf8", timeout: opts.timeout ?? 120000, ...opts });
    }
    function curl(args) {
      return run("curl.exe", ["-sS", "--max-time", "25", ...args], { timeout: 30000 });
    }
    async function sha256File(p) {
      const buf = await readFile(p);
      return createHash("sha256").update(buf).digest("hex");
    }
    async function ensureHelper(name, allowDownload = true) {
      const h = (await helpers())[name];
      if (!h) throw new Error("unknown helper " + name);
      const dest = path.join(binDir, h.bin);
      // expected hash of the installed binary itself: for "none" archives that is
      // h.sha256; for extracted archives it is h.binSha256 when pinned.
      const wantBinHash = h.archive === "none" ? h.sha256 : (h.binSha256 || null);
      try {
        await stat(dest);
        if (!wantBinHash) return dest; // no pinned binary hash: accept presence (archive was verified at download time)
        const got = await sha256File(dest);
        if (got === wantBinHash) return dest; // installed & verified
      } catch {}
      if (!allowDownload) {
        throw new Error(
          name + " is not installed (or its hash is unverified); run /tunnelr setup first — auto-rotate never downloads helpers without approval",
        );
      }
      // download to a temp name, verify sha256, then move into place
      await mkdir(path.dirname(dest), { recursive: true }); // bin may live in a subfolder (e.g. tor/tor.exe)
      const tmp = dest + ".download";
      const dl = run("curl.exe", ["-sSL", "--max-time", "300", "-o", tmp, h.url], { timeout: 320000 });
      if (dl.status !== 0) throw new Error("download failed for " + name + " (curl exit " + dl.status + "): " + (dl.stderr || dl.error || ""));
      const got = await sha256File(tmp);
      if (got !== h.sha256) {
        await rm(tmp, { force: true });
        throw new Error("sha256 mismatch for " + name + " (got " + got + ", want " + h.sha256 + ")");
      }
      if (h.archive === "tar.gz") {
        await run("tar.exe", ["-xzf", tmp, "-C", binDir], { timeout: 60000 });
        await rm(tmp, { force: true });
        const bin = path.join(binDir, h.bin);
        try { await stat(bin); } catch { throw new Error("archive did not contain " + h.bin); }
        return bin;
      }
      await rm(dest, { force: true });
      await rename(tmp, dest);
      return dest;
    }

    // ---- 9router integration --------------------------------------------
    function parseCookie(res) {
      const sc = res.headers.getSetCookie?.() ?? [];
      const raw = sc[0] ?? res.headers.get("set-cookie") ?? "";
      return raw.split(";")[0] ?? "";
    }
    async function nineRouterAuth(s) {
      const password = process.env.OPENCODE_KU_9ROUTER_PASSWORD || s.nineRouter.password || "123456";
      const res = await fetch(s.nineRouter.baseUrl + "/api/auth/login", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ password }),
      });
      if (!res.ok) throw new Error("9router login failed: HTTP " + res.status);
      const cookie = parseCookie(res);
      if (!cookie) throw new Error("9router login returned no cookie");
      return cookie;
    }
    async function nineRouterPatch(s, body) {
      const cookie = await nineRouterAuth(s);
      const res = await fetch(s.nineRouter.baseUrl + "/api/settings", {
        method: "PATCH",
        headers: { "content-type": "application/json", cookie },
        body: JSON.stringify(body),
      });
      if (!res.ok) throw new Error("9router settings PATCH failed: HTTP " + res.status + " " + (await res.text()).slice(0, 200));
      return res.json().catch(() => ({}));
    }
    async function nineRouterGet(s) {
      const cookie = await nineRouterAuth(s);
      const res = await fetch(s.nineRouter.baseUrl + "/api/settings", { headers: { cookie } });
      if (!res.ok) throw new Error("9router settings GET failed: HTTP " + res.status);
      return res.json();
    }

    // ---- WARP (wireproxy + wgcf) -----------------------------------------
    function parseWgcfToml(text) {
      const section = {};
      let cur = null;
      for (const line of text.split(/\r?\n/)) {
        const t = line.trim();
        if (!t || t.startsWith("#")) continue;
        const sec = t.match(/^\[([^\]]+)\]$/);
        if (sec) { cur = sec[1]; section[cur] = section[cur] || {}; continue; }
        const kv = t.match(/^([A-Za-z0-9_]+)\s*=\s*(.*)$/);
        if (kv && cur) section[cur][kv[1]] = kv[2].replace(/^"|"$/g, "");
      }
      return section;
    }
    // wireproxy resolves through the DNS list we write here. IPv6 DNS lookups
    // timed out during live testing on this network, so prefer IPv4 resolvers.
    function ipv4Dns(dns) {
      const list = String(dns || "1.1.1.1").split(",").map((x) => x.trim()).filter(Boolean);
      const v4 = list.filter((x) => !x.includes(":"));
      return (v4.length ? v4 : ["1.1.1.1", "1.0.0.1"]).join(", ");
    }
    function writeWireproxyConf(parsed) {
      const i = parsed.Interface || {};
      const p = parsed.Peer || {};
      const lines = [
        "[Interface]",
        "Address = " + (i.Address || "172.16.0.2/32"),
        "PrivateKey = " + (i.PrivateKey || ""),
        "DNS = " + ipv4Dns(i.DNS),
        "[Peer]",
        "PublicKey = " + (p.PublicKey || "bmXOC+F1FxEMF9dyiK2H5/1SUtzH0JuVo51h2wPfgyo="),
        "Endpoint = " + (p.Endpoint || "engage.cloudflareclient.com:2408"),
        "AllowedIPs = " + (p.AllowedIPs || "0.0.0.0/0, ::/0"),
        "PersistentKeepalive = 25",
        "[http]",
        "BindAddress = 127.0.0.1:25344",
        "[Socks5]",
        "BindAddress = 127.0.0.1:25345",
        "",
      ];
      return lines.join("\n");
    }
    function stopTracked(s, key) {
      const pid = s[key]?.pid;
      if (pid) { try { spawnSync("taskkill", ["/PID", String(pid), "/T", "/F"], { encoding: "utf8" }); } catch {} s[key].pid = null; }
    }
    // Free a TCP port from an orphaned listener (e.g. previous run crashed or
    // state.json was lost). Matches LISTENING sockets on the exact port only.
    async function killPortOwner(port) {
      const r = run("netstat.exe", ["-ano", "-p", "TCP"], { timeout: 15000 });
      if (r.status !== 0) return;
      const re = new RegExp("TCP\\s+\\S+:" + port + "\\s+\\S+\\s+LISTENING\\s+(\\d+)", "gi");
      for (const m of (r.stdout || "").matchAll(re)) {
        const pid = m[1];
        if (pid && pid !== "0") {
          try { spawnSync("taskkill", ["/PID", pid, "/T", "/F"], { encoding: "utf8", timeout: 15000 }); } catch {}
        }
      }
    }
    async function startWireproxy(s, allowDownload = true) {
      const wgcfExe = await ensureHelper("wgcf", allowDownload);
      const wpExe = await ensureHelper("wireproxy", allowDownload);
      // fresh identity every start: this is what makes rotation actually rotate
      await rm(path.join(netDir, "wgcf-account.toml"), { force: true });
      await rm(path.join(netDir, "wgcf-profile.conf"), { force: true });
      const reg = run(wgcfExe, ["register", "--accept-tos"], { cwd: netDir, timeout: 60000 });
      if (reg.status !== 0) throw new Error("wgcf register failed: " + (reg.stderr || reg.stdout || reg.error || ""));
      const gen = run(wgcfExe, ["generate"], { cwd: netDir, timeout: 60000 });
      if (gen.status !== 0) throw new Error("wgcf generate failed: " + (gen.stderr || gen.stdout || gen.error || ""));
      const parsed = parseWgcfToml(await readFile(path.join(netDir, "wgcf-profile.conf"), "utf8"));
      const confPath = path.join(netDir, "wireproxy.conf");
      await writeFile(confPath, writeWireproxyConf(parsed), "utf8");
      // validate config before spawning (wireproxy --configtest)
      const test = run(wpExe, ["-n", "-c", confPath], { cwd: netDir, timeout: 30000 });
      if (test.status !== 0) {
        throw new Error("wireproxy configtest failed: " + ((test.stderr || test.stdout || "").trim().slice(0, 300)));
      }
      // free our ports from any orphaned previous run before spawning fresh
      await killPortOwner(25344);
      await killPortOwner(25345);
      stopTracked(s, "warp");
      const logFd = openSync(path.join(netDir, "wireproxy.log"), "a");
      let child;
      try {
        child = spawn(wpExe, ["-c", confPath], { detached: true, stdio: ["ignore", logFd, logFd], windowsHide: true });
      } finally {
        closeSync(logFd); // the child keeps its own inherited handle
      }
      child.on("error", (e) => log("wireproxy spawn error:", e.message || e));
      child.unref();
      s.warp.pid = child.pid;
      // wait for the proxy to come up and the WARP tunnel to establish
      for (let i = 0; i < 15; i++) {
        const r = run("curl.exe", ["-sS", "--max-time", "8", "-x", "http://127.0.0.1:25344", "https://1.1.1.1/cdn-cgi/trace"], { timeout: 12000 });
        if (r.status === 0 && /warp=on/.test(r.stdout || "")) break;
        await new Promise((res) => setTimeout(res, 1000));
      }
      return confPath;
    }
    async function verifyWarp(s) {
      // The WARP handshake can finish late (fresh wgcf account, slow network);
      // retry a few times before declaring failure so a slow tunnel doesn't
      // fail an otherwise healthy setup.
      let r = null, lastErr = "";
      for (let i = 0; i < 3; i++) {
        r = curl(["-x", "http://127.0.0.1:25344", "https://1.1.1.1/cdn-cgi/trace"]);
        if (r.status === 0) break;
        lastErr = r.stderr || r.error || "curl exit " + r.status;
        if (i < 2) await new Promise((res) => setTimeout(res, 3000));
      }
      if (!r || r.status !== 0) return { ok: false, error: "trace via proxy failed: " + lastErr };
      const warp = (r.stdout.match(/^warp=(.*)$/m) || [])[1]?.trim();
      const ip = (r.stdout.match(/^ip=(.*)$/m) || [])[1]?.trim();
      const ok = !!ip && warp !== "off" && warp !== undefined;
      return { ok, warp, ip, raw: (r.stdout || "").slice(0, 400) };
    }
    // A candidate exit is rejected when it is the same IP (IPv4) or the same /64
    // (IPv6) as the exit we are rotating away from, or is still in the burned list.
    function freshExitProblem(ip, before, burnedIps, now = Date.now()) {
      if (!ip) return "no exit IP reported";
      if (before && sameExit(before, ip)) {
        return "same exit " + (String(ip).includes(":") ? "/64" : "IP") + " as before (" + ip + ")";
      }
      if (isBurnedIp(ip, burnedIps, now)) return "exit " + ip + " is still in the burned list";
      return null;
    }
    async function rotateWarp(s, reason, allowDownload = true) {
      const before = s.warp.ip;
      const healing = HEAL_REASONS.has(reason);
      s.burnedIps = healing || !before
        ? pruneBurnedIps(s.burnedIps)
        : markBurnedIps(s.burnedIps, before, reason);
      let lastProblem = "";
      try {
        for (let attempt = 1; attempt <= MAX_ROTATE_ATTEMPTS; attempt++) {
          await startWireproxy(s, allowDownload);
          const v = await verifyWarp(s);
          if (!v.ok) {
            lastProblem = "warp verify failed: " + (v.error || JSON.stringify(v));
            continue;
          }
          const problem = healing ? null : freshExitProblem(v.ip, before, s.burnedIps);
          if (problem) {
            lastProblem = problem;
            continue;
          }
          s.warp.ip = v.ip;
          s.warp.rotatedAt = new Date().toISOString();
          s.lastVerify = { mode: "warp", ...v, at: new Date().toISOString() };
          s.rotations.push({
            at: new Date().toISOString(),
            from: before,
            to: v.ip,
            reason,
            mode: "warp",
            changed: !before || !sameExit(before, v.ip),
            attempts: attempt,
          });
          s.lastError = null; // success clears any previous failure
          return { ...v, attempts: attempt };
        }
        throw new Error("warp rotation gave up after " + MAX_ROTATE_ATTEMPTS + " attempts: " + (lastProblem || "no verified exit"));
      } catch (e) {
        stopTracked(s, "warp"); // no orphaned wireproxy when a rotation fails
        s.lastError = String(e.message || e);
        throw e;
      }
    }

    // ---- Tor --------------------------------------------------------------
    async function startTor(s, allowDownload = true) {
      const exe = await ensureHelper("tor", allowDownload);
      stopTracked(s, "tor");
      // headless expert-bundle tor with an explicit config (no GUI, no system writes)
      const torrcPath = path.join(netDir, "torrc");
      const dataDir = path.join(netDir, "tor-data").replace(/\\/g, "/");
      const logPath = path.join(netDir, "tor.log").replace(/\\/g, "/");
      await writeFile(torrcPath, ["SocksPort 9050", "DataDirectory " + dataDir, "Log notice file " + logPath, ""].join("\n"), "utf8");
      await mkdir(path.join(netDir, "tor-data"), { recursive: true });
      const child = spawn(exe, ["-f", torrcPath], { detached: true, stdio: "ignore", windowsHide: true });
      child.on("error", (e) => log("tor spawn error:", e.message || e));
      child.unref();
      s.tor.pid = child.pid;
      // Expert-bundle tor listens on 9050 (9150 kept as fallback); skip the HTTP
      // check while the port is still closed so a dead tor fails fast instead of
      // burning a 25 s curl per round.
      for (let i = 0; i < 45; i++) {
        for (const port of [9050, 9150]) {
          if (!(await portOpen(port))) continue;
          const r = curl(["-x", "socks5h://127.0.0.1:" + port, "https://check.torproject.org/api/ip"]);
          if (r.status === 0 && /"IsTor"\s*:\s*true/i.test(r.stdout || "")) { s.tor.port = port; return port; }
        }
        await new Promise((res) => setTimeout(res, 1000));
      }
      throw new Error("tor SOCKS proxy not reachable after start");
    }
    async function verifyTor(s) {
      const port = s.tor.port || 9050;
      const r = curl(["-x", "socks5h://127.0.0.1:" + port, "https://check.torproject.org/api/ip"]);
      if (r.status !== 0) return { ok: false, error: "tor trace failed: " + (r.stderr || r.error || "") };
      const ip = (r.stdout.match(/"IP"\s*:\s*"([^"]+)"/) || [])[1];
      const isTor = /"IsTor"\s*:\s*true/i.test(r.stdout || "");
      return { ok: !!ip && isTor, ip, isTor, raw: (r.stdout || "").slice(0, 200) };
    }
    async function rotateTor(s, reason, allowDownload = true) {
      const before = s.tor.ip;
      const healing = HEAL_REASONS.has(reason);
      s.burnedIps = healing || !before
        ? pruneBurnedIps(s.burnedIps)
        : markBurnedIps(s.burnedIps, before, reason);
      let lastProblem = "";
      try {
        for (let attempt = 1; attempt <= MAX_ROTATE_ATTEMPTS; attempt++) {
          await startTor(s, allowDownload);
          const v = await verifyTor(s);
          if (!v.ok) {
            lastProblem = "tor verify failed: " + (v.error || JSON.stringify(v));
            continue;
          }
          const problem = healing ? null : freshExitProblem(v.ip, before, s.burnedIps);
          if (problem) {
            lastProblem = problem;
            continue;
          }
          s.tor.ip = v.ip;
          s.tor.rotatedAt = new Date().toISOString();
          s.lastVerify = { mode: "tor", ...v, at: new Date().toISOString() };
          s.rotations.push({
            at: new Date().toISOString(),
            from: before,
            to: v.ip,
            reason,
            mode: "tor",
            changed: !before || !sameExit(before, v.ip),
            attempts: attempt,
          });
          s.lastError = null; // success clears any previous failure
          return { ...v, attempts: attempt };
        }
        throw new Error("tor rotation gave up after " + MAX_ROTATE_ATTEMPTS + " attempts: " + (lastProblem || "no verified exit"));
      } catch (e) {
        stopTracked(s, "tor"); // no orphaned tor when a rotation fails
        s.lastError = String(e.message || e);
        throw e;
      }
    }

    // ---- apply / rotate dispatcher ---------------------------------------
    function proxyUrlFor(mode, s) {
      return mode === "warp" ? "http://127.0.0.1:25344" : "socks5h://127.0.0.1:" + (s.tor.port || 9050);
    }
    async function applyMode(s, mode, reason) {
      if (mode === "direct") {
        stopTracked(s, "warp");
        stopTracked(s, "tor");
        await nineRouterPatch(s, { outboundProxyEnabled: false });
        s.appliedProxy = { enabled: false };
        s.mode = "direct";
        s.lastError = null;
        return { mode: "direct", ok: true };
      }
      if (mode !== "warp" && mode !== "tor") throw new Error("unknown mode " + mode);
      // user-initiated: downloads allowed
      const v = await rotate(s, mode, reason || "setup");
      return { mode, ok: true, ip: v.ip };
    }
    async function rotate(s, mode, reason, allowDownload = true) {
      const m = mode === "direct" ? "warp" : mode; // direct falls back to warp
      const v = m === "warp" ? await rotateWarp(s, reason, allowDownload) : await rotateTor(s, reason, allowDownload);
      // point 9router's outbound at the freshly rotated proxy (app-scoped, not system-wide)
      await nineRouterPatch(s, {
        outboundProxyEnabled: true,
        outboundProxyUrl: proxyUrlFor(m, s),
        outboundNoProxy: "localhost,127.0.0.1,::1",
      });
      s.appliedProxy = { enabled: true, url: proxyUrlFor(m, s) };
      s.mode = m;
      return v;
    }
    // ---- liveness ----------------------------------------------------------
    // Detached helpers can die silently (machine restart/sleep, session cleanup
    // killing the process tree). Check the actual listening port, not the pid.
    function portOpen(port, host = "127.0.0.1", timeout = 1500) {
      return new Promise((res) => {
        const sock = net.connect({ port, host });
        const done = (ok) => { sock.destroy(); res(ok); };
        sock.setTimeout(timeout);
        sock.on("connect", () => done(true));
        sock.on("error", () => done(false));
        sock.on("timeout", () => done(false));
      });
    }
    function expectedPort(s) {
      if (s.mode === "warp") {
        const m = /:(\d{2,5})\s*$/.exec((s.appliedProxy && s.appliedProxy.url) || "");
        return m ? Number(m[1]) : 25344;
      }
      if (s.mode === "tor") return (s.tor && s.tor.port) || 9050;
      return null;
    }
    async function helperAlive(s) {
      const p = expectedPort(s);
      return p === null ? true : portOpen(p);
    }

    // ---- status formatting ------------------------------------------------
    async function statusText(s) {
      const lines = [];
      lines.push("**Tunnelr** — mode: `" + s.mode + "`");
      if (s.mode !== "direct") {
        const alive = await helperAlive(s);
        lines.push("- helper: " + (alive
          ? "running (port " + expectedPort(s) + " listening)"
          : "NOT running — state is stale; `/tunnelr on " + s.mode + "` restarts it"));
      }
      lines.push("- 9router: " + s.nineRouter.baseUrl + " (outbound proxy: " + JSON.stringify(s.appliedProxy || null) + ")");
      if (s.warp.ip) lines.push("- WARP exit: `" + s.warp.ip + "` (rotated " + (s.warp.rotatedAt || "-") + ")");
      if (s.tor.ip) lines.push("- Tor exit: `" + s.tor.ip + "` (rotated " + (s.tor.rotatedAt || "-") + ")");
      const pace = rotationPacing(s.rotations, Date.now());
      lines.push("- rotations last hour: " + pace.countLastHour + " / " + HOURLY_ROTATION_CAP);
      lines.push("- pacing: " + (pace.allowed ? "ready" : "wait " + formatWait(pace.waitMs) + " (" + pace.reason + ")"));
      lines.push("- burned IPs active: " + s.burnedIps.length + " / " + BURNED_IP_CAP + " (TTL 24h)");
      if (s.lastError) lines.push("- last error: " + s.lastError);
      // live check
      try {
        const set = await nineRouterGet(s);
        lines.push("- 9router outboundProxyEnabled: " + set.outboundProxyEnabled + " url: " + (set.outboundProxyUrl || "-"));
      } catch (e) { lines.push("- 9router unreachable: " + e.message); }
      return lines.join("\n");
    }

    // ---- command ----------------------------------------------------------
    const tunnelrHandler = async ({ sessionID, prompt }) => {
          const s = await loadState();
          const arg = (prompt.text || "").trim().toLowerCase();
          const [cmd, sub] = arg.split(/\s+/);
          let out;
          try {
            if (!cmd || cmd === "status") {
              out = await statusText(s);
            } else if (cmd === "data") {
              const h = await helpers();
              const lines = ["**Tunnelr doctor**"];
              for (const [name, def] of Object.entries(h)) {
                const p = path.join(binDir, def.bin);
                let present = false, ok = false;
                try { await stat(p); present = true; } catch {}
                if (present) {
                  // same expectation as ensureHelper: "none" archives pin the binary
                  // hash directly (sha256); extracted archives verify the archive at
                  // download time and, when binSha256 is pinned, the extracted binary.
                  if (def.archive === "none") {
                    ok = (await sha256File(p)) === def.sha256;
                  } else if (def.binSha256) {
                    ok = (await sha256File(p)) === def.binSha256;
                  } else {
                    ok = true; // archive hash verified at download; binary hash not pinned
                  }
                }
                lines.push("- " + name + " " + def.version + ": " + (present ? (ok ? "installed, sha256 OK" : "installed, SHA MISMATCH") : "not installed"));
              }
              lines.push("- state: " + statePath);
              lines.push("- mode: " + s.mode);
              out = lines.join("\n") + "\n\n" + (await statusText(s));
            } else if (cmd === "rotate") {
              const v = await rotate(s, s.mode, "manual");
              await saveState(s);
              out = "Rotated " + s.mode + " → exit `" + v.ip + "` (" + (s.mode === "warp" ? "warp=" + v.warp : "isTor=" + v.isTor)
                + (v.attempts > 1 ? ", " + v.attempts + " attempts" : "") + ").";
            } else if (cmd === "setup") {
              const mode = sub === "tor" ? "tor" : "warp";
              const r = await applyMode(s, mode, "setup");
              await saveState(s);
              out = "Setup " + r.mode + " OK → exit `" + r.ip + "`. 9router outbound proxy now " + JSON.stringify(s.appliedProxy) + ".";
            } else if (cmd === "on") {
              const mode = sub === "tor" ? "tor" : sub === "warp" ? "warp" : (s.mode === "direct" ? "warp" : s.mode);
              const r = await applyMode(s, mode, "on");
              await saveState(s);
              out = "Tunnelr ON (" + r.mode + ") → exit `" + r.ip + "`.";
            } else if (cmd === "off") {
              await applyMode(s, "direct", "off");
              await saveState(s);
              out = "Network OFF → mode direct, 9router outbound proxy disabled.";
            } else {
              out = "Unknown /tunnelr subcommand `" + cmd + "`. Use: status | data | rotate | setup warp|tor | on [warp|tor] | off";
            }
          } catch (e) {
            s.lastError = String(e.message || e);
            try { await saveState(s); } catch {}
            out = "**/tunnelr " + (cmd || "status") + " failed:** " + s.lastError + "\n\n" + (await statusText(s).catch(() => ""));
          }
      await ctx.session.synthetic({ sessionID, text: out });
    };

    await ctx.command.transform((editor) => {
      const desc = "Tunnelr — global egress layer for OpenCode (status/data/rotate/setup/on/off)";
      editor.add({ name: "tunnelr", description: desc, execute: tunnelrHandler });
      editor.add({ name: "network", description: "Alias of /tunnelr (Tunnelr egress layer)", execute: tunnelrHandler });
    });

    // ---- auto-rotate on provider limit -----------------------------------
    // One rotated retry per request cycle. The hook may first see attempt 2 for
    // some error types (OpenCode already retried internally for provider.free-limit),
    // so we dedupe by "just rotated for this session" (30s window) instead of by
    // attempt number. Auto-rotate never downloads helpers (allowDownload=false);
    // a missing helper fails open (retry with default-ish delay).
    const lastRotateAt = new Map(); // sessionID → ms timestamp (limit rotation, or paced retry slot)
    const lastHealAt = new Map(); // sessionID → ms timestamp (last self-heal attempt)
    // Serialize hook and startup-heal work: concurrent sessions must not rotate
    // in parallel, bypass pacing, or overwrite each other's state update.
    let hookQueue = Promise.resolve();
    const withHookLock = (fn) => {
      const run = hookQueue.then(fn, fn);
      hookQueue = run.catch(() => {});
      return run;
    };
    const hookDebug = async (line) => {
      try { await writeFile(path.join(netDir, "hook-debug.log"), new Date().toISOString() + " " + line + "\n", { flag: "a" }); } catch {}
    };
    await hookDebug("setup complete; retry hook registered");
    await ctx.session.hook("retry", async (event) => {
      await hookDebug("fired: session=" + event.sessionID + " attempt=" + event.attempt + " status=" + event.error?.status + " type=" + event.error?.type + " msg=" + String(event.error?.message || "").slice(0, 140));
      const msg = String(event.error?.message || "");
      const status = event.error?.status;
      const limitish = status === 429 || LIMIT_RE.test(msg);
      const proxyish = [502, 503, 504].includes(status) || /ECONNREFUSED|ECONNRESET|ETIMEDOUT|socket hang up|fetch failed|proxy/i.test(msg);
      if (!limitish && !proxyish) return; // other errors keep OpenCode's default policy
      await withHookLock(async () => {
      // Self-heal first: a dead helper (killed by restart/sleep/session cleanup)
      // makes 9router fail upstream. Restart it without downloading. At most one
      // heal attempt per session per 30s, so a failing heal cannot spin helpers
      // on every retry.
      const now = Date.now();
      const recentlyRotated = now - (lastRotateAt.get(event.sessionID) || 0) < 30000;
      try {
        const s0 = await loadState();
        if (s0.mode !== "direct" && !(await helperAlive(s0))) {
          if (now - (lastHealAt.get(event.sessionID) || 0) < 30000) {
            await hookDebug("auto-heal skipped: heal attempted less than 30s ago");
          } else {
            lastHealAt.set(event.sessionID, now);
            try {
              const v = await rotate(s0, s0.mode, "auto-heal", false); // no auto-download
              await saveState(s0);
              await hookDebug("auto-heal: " + s0.mode + " restarted → exit " + v.ip);
            } catch (e) {
              await hookDebug("auto-heal failed: " + (e.message || e));
            }
          }
        }
      } catch (e) {
        await hookDebug("auto-heal failed: " + (e.message || e));
      }
      if (!limitish) {
        event.decision = { retry: true, delay: 3000 };
        await hookDebug("decision: retry=true delay=3000 (proxy/upstream error)");
        return;
      }
      if (recentlyRotated) {
        // this session's rotated retry was just spent → stop retrying (max 1 per request)
        event.decision = { retry: false };
        await hookDebug("decision: retry=false (rotated retry already spent this cycle)");
        return;
      }
      const s = await loadState();
      if (s.mode === "direct") {
        event.decision = { retry: true, delay: 3000 }; // fail-open: no egress layer to rotate
        await hookDebug("decision: retry=true delay=3000 (direct mode, no rotation)");
        return;
      }
      const pace = rotationPacing(s.rotations, now);
      if (!pace.allowed) {
        s.lastError = "rotation paced: " + pace.reason + "; next rotation in " + formatWait(pace.waitMs);
        if (pace.waitMs <= MAX_PACED_RETRY_MS) {
          lastRotateAt.set(event.sessionID, now + pace.waitMs); // spend this request's retry waiting out the pace window
          await saveState(s);
          event.decision = { retry: true, delay: pace.waitMs };
          await hookDebug("decision: paced (" + pace.reason + ") → retry=true delay=" + pace.waitMs);
        } else {
          await saveState(s);
          event.decision = { retry: false };
          await hookDebug("decision: paced (" + pace.reason + ", wait " + pace.waitMs + "ms) → retry=false");
        }
        return;
      }
      if (lastRotateAt.size > 500) lastRotateAt.clear(); // bound memory in long-lived servers
      if (lastHealAt.size > 500) lastHealAt.clear();
      try {
        const v = await rotate(s, s.mode, "limit", false); // no auto-download
        await saveState(s);
        lastRotateAt.set(event.sessionID, now);
        event.decision = { retry: true, delay: 4000 };
        await hookDebug("decision: rotated → " + v.ip + ", retry=true delay=4000");
        log("rotated on limit →", v.ip);
      } catch (e) {
        lastRotateAt.set(event.sessionID, now); // count the failed attempt as this cycle's one retry
        s.lastError = "auto-rotate on limit failed: " + (e.message || e);
        try { await saveState(s); } catch {}
        event.decision = { retry: true, delay: 3000 }; // fail-open: still retry once
        await hookDebug("decision: retry=true delay=3000 (rotate failed: " + (e.message || e) + ")");
      }
      });
    });

    log("loaded in", root, "mode:", (await loadState()).mode);
    // Self-heal on startup: if the saved mode's helper isn't listening anymore
    // (machine restarted/slept since last session), restart it quietly.
    (async () => {
      await withHookLock(async () => {
        try {
          const s = await loadState();
          if (s.mode !== "direct" && !(await helperAlive(s))) {
            const v = await rotate(s, s.mode, "autoload-heal", false); // no auto-download
            await saveState(s);
            log("auto-heal on load:", s.mode, "→ exit", v.ip);
          }
        } catch (e) {
          log("auto-heal on load failed:", e.message || e);
        }
      });
    })();
    return () => { lastRotateAt.clear(); lastHealAt.clear(); };
  },
};