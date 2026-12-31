// Tunnelr plugin test harness.
//
// Runs against the real plugin source with node:child_process mocked, so no
// helper binary is spawned, no port is killed and no network call is made.
// The Tor case binds SOCKS 9050 (the plugin's fixed port) and is skipped when
// that port is already in use.
//
//   node --experimental-test-module-mocks plugin/tunnelr/test.mjs
//
import { test, mock } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import crypto from "node:crypto";
import { fileURLToPath, pathToFileURL } from "node:url";

const PLUGIN_PATH = fileURLToPath(new URL("./index.js", import.meta.url));

// ---- mocked child_process ------------------------------------------------
const ctl = {
  warpQueue: [],
  torQueue: [],
  spawns: [],
  kills: [],
  wgcfRegisters: 0,
  wgcfGenerates: 0,
  curlCalls: [],
};
function resetCtl() {
  ctl.warpQueue = [];
  ctl.torQueue = [];
  ctl.spawns = [];
  ctl.kills = [];
  ctl.wgcfRegisters = 0;
  ctl.wgcfGenerates = 0;
  ctl.curlCalls = [];
}
function nextResponse(queue, kind, fallback) {
  const item = queue.shift();
  if (item === undefined) return fallback;
  if (typeof item === "string") {
    return kind === "warp" ? "ip=" + item + "\nwarp=on\n" : JSON.stringify({ IP: item, IsTor: true });
  }
  if (item && typeof item === "object") {
    if (typeof item.stdout === "string") return item.stdout;
    if (item.ip) return kind === "warp" ? "ip=" + item.ip + "\nwarp=on\n" : JSON.stringify({ IP: item.ip, IsTor: true });
  }
  return fallback;
}
function mockSpawnSync(exe, args = [], opts = {}) {
  const name = path.basename(String(exe)).toLowerCase();
  if (name === "curl.exe") {
    ctl.curlCalls.push([...args]);
    const url = args[args.length - 1] || "";
    if (url.includes("cdn-cgi/trace")) {
      // startWireproxy probes with --max-time 8; verifyWarp uses --max-time 25.
      const probe = args.includes("8");
      const stdout = probe
        ? "ip=198.51.100.1\nwarp=on\n"
        : nextResponse(ctl.warpQueue, "warp", "ip=198.51.100.250\nwarp=on\n");
      return { status: 0, stdout, stderr: "" };
    }
    if (url.includes("check.torproject.org")) {
      const stdout = nextResponse(ctl.torQueue, "tor", JSON.stringify({ IP: "198.51.100.251", IsTor: true }));
      return { status: 0, stdout, stderr: "" };
    }
    return { status: 0, stdout: "", stderr: "" };
  }
  if (name === "wgcf.exe") {
    if (args.includes("register")) ctl.wgcfRegisters++;
    if (args.includes("generate")) {
      ctl.wgcfGenerates++;
      const profile = [
        "[Interface]",
        "Address = 172.16.0.2/32",
        "PrivateKey = private",
        "DNS = 1.1.1.1",
        "[Peer]",
        "PublicKey = bmXOC+F1FxEMF9dyiK2H5/1SUtzH0JuVo51h2wPfgyo=",
        "Endpoint = engage.cloudflareclient.com:2408",
        "AllowedIPs = 0.0.0.0/0, ::/0",
        "",
      ].join("\n");
      fs.writeFileSync(path.join(opts.cwd || ".", "wgcf-profile.conf"), profile, "utf8");
    }
    return { status: 0, stdout: "", stderr: "" };
  }
  if (name === "wireproxy.exe") return { status: 0, stdout: "", stderr: "" };
  if (name === "taskkill") { ctl.kills.push([...args]); return { status: 0, stdout: "", stderr: "" }; }
  if (name === "netstat.exe") return { status: 0, stdout: "", stderr: "" };
  return { status: 0, stdout: "", stderr: "" };
}
function mockSpawn(exe, args = [], opts = {}) {
  const child = { pid: 90000 + ctl.spawns.length, on() {}, unref() {} };
  ctl.spawns.push({ exe: String(exe), args: [...args], pid: child.pid });
  return child;
}

mock.module("node:child_process", { exports: { spawn: mockSpawn, spawnSync: mockSpawnSync } });
const mod = await import(pathToFileURL(PLUGIN_PATH).href);
const plugin = mod.default;
const { ipBucket, sameExit, pruneBurnedIps, markBurnedIps, isBurnedIp, rotationPacing, formatWait } = mod;

// ---- global fetch stub (9router) ---------------------------------------
globalThis.fetch = async (url, init = {}) => {
  const u = String(url);
  if (u.endsWith("/api/auth/login")) {
    const headers = new Headers();
    headers.append("set-cookie", "sid=test; Path=/");
    return new Response("", { status: 200, headers });
  }
  if (init.method === "PATCH") return new Response(JSON.stringify({ ok: true }), { status: 200 });
  return new Response(JSON.stringify({ outboundProxyEnabled: true, outboundProxyUrl: "http://127.0.0.1:25344" }), { status: 200 });
};

// ---- harness helpers ----------------------------------------------------
const sha256 = (text) => crypto.createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex");
const HOUR = 60 * 60 * 1000;
const iso = (ms = Date.now()) => new Date(ms).toISOString();
const listeners = [];
async function listen(port = 0) {
  const srv = net.createServer((sock) => sock.destroy());
  await new Promise((res, rej) => {
    srv.once("error", rej);
    srv.listen(port, "127.0.0.1", res);
  });
  listeners.push(srv);
  return srv.address().port;
}
async function closeListeners() {
  while (listeners.length) {
    const srv = listeners.pop();
    await new Promise((res) => srv.close(res));
  }
}
async function closeListener(srv) {
  const i = listeners.indexOf(srv);
  if (i !== -1) listeners.splice(i, 1);
  await new Promise((res) => srv.close(res));
}

async function makeEnv(seedState = null) {
  resetCtl();
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "tunnelr-plugin-test-"));
  const root = path.join(dir, ".opencode");
  const binDir = path.join(root, "tools", "bin");
  const netDir = path.join(root, "network");
  await fsp.mkdir(path.join(binDir, "tor"), { recursive: true });
  await fsp.mkdir(netDir, { recursive: true });
  const wgcf = "dummy-wgcf";
  const wireproxy = "dummy-wireproxy";
  const tor = "dummy-tor";
  await fsp.writeFile(path.join(binDir, "wgcf.exe"), wgcf);
  await fsp.writeFile(path.join(binDir, "wireproxy.exe"), wireproxy);
  await fsp.writeFile(path.join(binDir, "tor", "tor.exe"), tor);
  await fsp.writeFile(path.join(root, "tools", "manifest.json"), JSON.stringify({
    helpers: {
      wireproxy: { version: "test", url: "https://invalid/wireproxy", sha256: "unused", binSha256: sha256(wireproxy), bin: "wireproxy.exe", archive: "tar.gz" },
      wgcf: { version: "test", url: "https://invalid/wgcf", sha256: sha256(wgcf), bin: "wgcf.exe", archive: "none" },
      tor: { version: "test", url: "https://invalid/tor", sha256: "unused", binSha256: sha256(tor), bin: "tor/tor.exe", archive: "tar.gz" },
    },
  }, null, 2));
  const statePath = path.join(netDir, "state.json");
  if (seedState) await fsp.writeFile(statePath, JSON.stringify(seedState, null, 2));
  const commands = new Map();
  const hooks = new Map();
  const synthetic = [];
  const ctx = {
    location: { directory: dir },
    command: { transform: async (fn) => fn({ add: (c) => commands.set(c.name, c) }) },
    session: {
      synthetic: async (x) => synthetic.push(x),
      hook: async (name, fn) => hooks.set(name, fn),
    },
  };
  await plugin.setup(ctx);
  await new Promise((r) => setTimeout(r, 30)); // let the async startup self-heal settle
  return {
    dir, root, netDir, statePath, ctx, commands, hooks, synthetic,
    readState: async () => JSON.parse(await fsp.readFile(statePath, "utf8")),
    writeState: async (s) => fsp.writeFile(statePath, JSON.stringify(s, null, 2)),
    cmd: async (text, sessionID = "ses_test") => {
      const before = synthetic.length;
      await commands.get("tunnelr").execute({ sessionID, prompt: { text } });
      return synthetic[before].text;
    },
    hook: async (event) => hooks.get("retry")(event),
    cleanup: async () => { await closeListeners(); await fsp.rm(dir, { recursive: true, force: true }); },
  };
}

function warpState({ ip, port, rotations = [], burnedIps = [], mode = "warp" }) {
  return {
    mode,
    nineRouter: { baseUrl: "http://127.0.0.1:20128", password: "" },
    warp: { pid: 111, ip, rotatedAt: iso() },
    tor: { pid: null, ip: null, rotatedAt: null },
    rotations,
    burnedIps,
    lastVerify: null,
    lastError: null,
    appliedProxy: mode === "warp" ? { enabled: true, url: "http://127.0.0.1:" + port } : { enabled: false },
  };
}

// ---- pure function tests ------------------------------------------------
test("ipBucket: IPv4 exact and IPv6 /64 grouping", () => {
  assert.equal(ipBucket("104.28.1.1"), "v4:104.28.1.1");
  assert.notEqual(ipBucket("104.28.1.1"), ipBucket("104.28.1.2"));
  const a = ipBucket("2a09:bac5:1234:5678::1");
  const b = ipBucket("2A09:BAC5:1234:5678:ffff:1:2:3");
  const c = ipBucket("2a09:bac5:1234:5679::1");
  assert.equal(a, "v6:2a09:bac5:1234:5678::/64");
  assert.equal(a, b);
  assert.notEqual(a, c);
  assert.equal(ipBucket("::ffff:1.2.3.4"), ipBucket("1.2.3.4"));
  assert.equal(ipBucket("fe80::1%eth0"), ipBucket("fe80::1"));
  assert.equal(ipBucket(""), "");
  assert.equal(sameExit("104.28.1.1", "104.28.1.1"), true);
  assert.equal(sameExit("2a09:bac5:1234:5678::1", "2a09:bac5:1234:5678::2"), true);
  assert.equal(sameExit(null, "104.28.1.1"), false);
});

test("pruneBurnedIps: TTL, dedupe by bucket, cap and invalid entries", () => {
  const now = Date.now();
  const list = [
    { ip: "104.28.1.1", at: iso(now - 60 * 60 * 1000), reason: "old" },
    { ip: "104.28.1.1", at: iso(now - 60 * 1000), reason: "new" },
    { ip: "104.28.2.2", at: iso(now - 25 * HOUR), reason: "expired" },
    { ip: "2a09:bac5:1:2::1", at: iso(now - 2 * HOUR), reason: "v6 old" },
    { ip: "2a09:bac5:1:2::99", at: iso(now - 5 * 60 * 1000), reason: "v6 new" },
    { ip: "104.28.3.3", at: "not-a-date", reason: "bad" },
    null,
  ];
  const pruned = pruneBurnedIps(list, now);
  assert.equal(pruned.length, 2);
  assert.deepEqual(pruned.map((e) => e.ip).sort(), ["104.28.1.1", "2a09:bac5:1:2::99"]);
  assert.equal(pruned.find((e) => e.ip === "104.28.1.1").reason, "new");
  assert.equal(pruned.find((e) => e.ip === "2a09:bac5:1:2::99").reason, "v6 new");

  const many = [];
  for (let i = 0; i < 250; i++) many.push({ ip: "10.0.0." + i, at: iso(now - (250 - i) * 1000), reason: "x" });
  // 250 is over the last octet range but still a valid set of raw keys for the cap test
  const capped = pruneBurnedIps(many, now);
  assert.equal(capped.length, 200);
  assert.equal(capped[0].ip, "10.0.0.50");
  assert.equal(capped[capped.length - 1].ip, "10.0.0.249");
});

test("markBurnedIps / isBurnedIp: exclusion, refresh and TTL", () => {
  const now = Date.now();
  let list = markBurnedIps([], "2a09:bac5:1:2::1", "limit", now - 1000);
  assert.equal(list.length, 1);
  assert.equal(isBurnedIp("2a09:bac5:1:2::ffff", list, now), true);
  assert.equal(isBurnedIp("2a09:bac5:1:3::1", list, now), false);
  assert.equal(isBurnedIp("2a09:bac5:1:2::1", list, now + 24 * HOUR + 1), false);
  list = markBurnedIps(list, "2a09:bac5:1:2::99", "manual", now);
  assert.equal(list.length, 1);
  assert.equal(list[0].ip, "2a09:bac5:1:2::99");
  assert.equal(list[0].reason, "manual");
  for (let i = 0; i < 250; i++) list = markBurnedIps(list, "10.0.0." + i, "x", now + i);
  assert.equal(list.length, 200);
  assert.equal(list[list.length - 1].ip, "10.0.0.249");
});

test("rotationPacing: ladder, hard ceiling and window expiry", () => {
  const now = Date.now();
  const mk = (n, lastAgeMs, spreadMs = 0) => Array.from({ length: n }, (_, i) => ({
    at: iso(now - lastAgeMs - (spreadMs ? (spreadMs * (n - 1 - i)) / Math.max(1, n - 1) : 0)),
  }));
  assert.deepEqual(
    { allowed: rotationPacing([], now).allowed, count: rotationPacing([], now).countLastHour },
    { allowed: true, count: 0 },
  );
  assert.equal(rotationPacing(mk(2, 1000), now).allowed, true);

  const p3 = rotationPacing(mk(3, 10_000), now);
  assert.equal(p3.allowed, false);
  assert.equal(p3.waitMs, 20_000);
  assert.equal(p3.gapMs, 30_000);
  assert.match(p3.reason, /cooldown/);

  const p6 = rotationPacing(mk(6, 60_000), now);
  assert.equal(p6.allowed, true);
  const p6b = rotationPacing(mk(6, 10_000), now);
  assert.equal(p6b.waitMs, 50_000);
  assert.equal(p6b.gapMs, 60_000);

  const p12 = rotationPacing(mk(12, 1000), now);
  assert.equal(p12.waitMs, 2 * 60 * 1000 - 1000);
  const p20 = rotationPacing(mk(20, 1000), now);
  assert.equal(p20.waitMs, 5 * 60 * 1000 - 1000);

  // 30 rotations in the last 5 minutes: hard ceiling waits until the oldest ages out
  const p30 = rotationPacing(mk(30, 0, 5 * 60 * 1000), now);
  assert.equal(p30.countLastHour, 30);
  assert.equal(p30.allowed, false);
  assert.equal(p30.waitMs, 55 * 60 * 1000);
  assert.match(p30.reason, /hourly cap 30\/hour/);

  // entries older than an hour are ignored
  const pOld = rotationPacing([{ at: iso(now - 2 * HOUR) }, { at: iso(now - 1.1 * HOUR) }], now);
  assert.equal(pOld.countLastHour, 0);
  assert.equal(pOld.allowed, true);
});

test("formatWait", () => {
  assert.equal(formatWait(1), "1s");
  assert.equal(formatWait(500), "1s");
  assert.equal(formatWait(30_000), "30s");
  assert.equal(formatWait(90_000), "1m 30s");
  assert.equal(formatWait(300_000), "5m");
});

// ---- integration tests with mocked child_process -------------------------
test("WARP rotate rejects same IPv4, retries and accepts a fresh exit", async () => {
  const port = await listen();
  const env = await makeEnv(warpState({ ip: "104.28.1.10", port }));
  try {
    ctl.warpQueue = ["104.28.1.10", "104.28.1.11"];
    const out = await env.cmd("rotate");
    assert.match(out, /Rotated warp/);
    assert.match(out, /104\.28\.1\.11/);
    assert.match(out, /2 attempts/);
    const s = await env.readState();
    assert.equal(s.warp.ip, "104.28.1.11");
    assert.equal(s.rotations.length, 1);
    assert.equal(s.rotations[0].from, "104.28.1.10");
    assert.equal(s.rotations[0].to, "104.28.1.11");
    assert.equal(s.rotations[0].attempts, 2);
    assert.equal(s.rotations[0].changed, true);
    assert.equal(s.rotations[0].reason, "manual");
    assert.equal(s.burnedIps.length, 1);
    assert.equal(s.burnedIps[0].ip, "104.28.1.10");
    assert.equal(s.burnedIps[0].reason, "manual");
    assert.equal(s.lastError, null);
    assert.equal(ctl.spawns.length, 2);
    assert.equal(ctl.wgcfRegisters, 2);
  } finally {
    await env.cleanup();
  }
});

test("WARP rotate rejects same IPv6 /64 then accepts a different /64", async () => {
  const port = await listen();
  const env = await makeEnv(warpState({ ip: "2a09:bac5:0001:0002::1", port }));
  try {
    ctl.warpQueue = ["2a09:bac5:1:2:ffff:1:2:3", "2a09:bac5:1:3::1"];
    const out = await env.cmd("rotate");
    assert.match(out, /2a09:bac5:1:3::1/);
    assert.match(out, /2 attempts/);
    const s = await env.readState();
    assert.equal(s.warp.ip, "2a09:bac5:1:3::1");
    assert.equal(s.rotations.length, 1);
    assert.equal(s.rotations[0].attempts, 2);
    assert.equal(s.burnedIps.length, 1);
    assert.equal(s.burnedIps[0].ip, "2a09:bac5:0001:0002::1");
  } finally {
    await env.cleanup();
  }
});

test("WARP rotate gives up after MAX_ROTATE_ATTEMPTS when every exit is in the burned list", async () => {
  const port = await listen();
  const now = Date.now();
  const env = await makeEnv(warpState({
    ip: "104.28.1.10",
    port,
    burnedIps: [{ ip: "104.28.1.99", at: iso(now - 1000), reason: "limit" }],
  }));
  try {
    ctl.warpQueue = ["104.28.1.99", "104.28.1.99", "104.28.1.99", "104.28.1.99"];
    const out = await env.cmd("rotate");
    assert.match(out, /failed/);
    assert.match(out, /gave up after 4 attempts/);
    assert.match(out, /burned list/);
    const s = await env.readState();
    assert.equal(s.warp.ip, "104.28.1.10");
    assert.match(s.lastError, /gave up after 4 attempts/);
    assert.equal(s.rotations.length, 0);
    assert.equal(ctl.spawns.length, 4);
    assert.ok(ctl.kills.length >= 1, "helper should be stopped when rotation fails");
    assert.ok(s.burnedIps.some((e) => e.ip === "104.28.1.10"), "previous exit is burned before retrying");
  } finally {
    await env.cleanup();
  }
});

test("Tor rotate rejects same exit, retries and accepts a fresh exit", async (t) => {
  let port;
  try {
    port = await listen(9050);
  } catch (e) {
    if (e.code === "EADDRINUSE") { t.skip("port 9050 is already in use"); return; }
    throw e;
  }
  const env = await makeEnv({
    mode: "tor",
    nineRouter: { baseUrl: "http://127.0.0.1:20128", password: "" },
    warp: { pid: null, ip: null, rotatedAt: null },
    tor: { pid: 222, ip: "192.42.116.109", rotatedAt: iso(), port: 9050 },
    rotations: [],
    burnedIps: [],
    lastVerify: null,
    lastError: null,
    appliedProxy: { enabled: true, url: "socks5h://127.0.0.1:9050" },
  });
  try {
    // startTor checks IsTor (IP ignored), verifyTor reads the exit IP.
    ctl.torQueue = ["198.51.100.1", "192.42.116.109", "198.51.100.2", "185.220.101.5"];
    const out = await env.cmd("rotate");
    assert.match(out, /Rotated tor/);
    assert.match(out, /185\.220\.101\.5/);
    assert.match(out, /2 attempts/);
    const s = await env.readState();
    assert.equal(s.tor.ip, "185.220.101.5");
    assert.equal(s.rotations.length, 1);
    assert.equal(s.rotations[0].mode, "tor");
    assert.equal(s.rotations[0].attempts, 2);
    assert.equal(s.burnedIps.length, 1);
    assert.equal(s.burnedIps[0].ip, "192.42.116.109");
  } finally {
    void port;
    await env.cleanup();
  }
});

test("retry hook: adaptive pacing blocks rotation and waits out a short window", async () => {
  const port = await listen();
  const now = Date.now();
  const rotations = [0, 1, 2].map((i) => ({ at: iso(now - 10_000 - (2 - i) * 100), to: "104.28.1." + (i + 1), reason: "limit" }));
  const env = await makeEnv(warpState({ ip: "104.28.1.10", port, rotations }));
  try {
    const event = { sessionID: "ses_a", attempt: 1, error: { status: 429, message: "rate limit" } };
    await env.hook(event);
    assert.equal(event.decision.retry, true);
    assert.ok(event.decision.delay > 15_000 && event.decision.delay <= 20_000, "delay should be the rest of the 30s gap, got " + event.decision.delay);
    assert.equal(ctl.spawns.length, 0, "no rotation while paced");
    const s = await env.readState();
    assert.equal(s.rotations.length, 3);
    assert.match(s.lastError, /rotation paced: cooldown after 3 rotations\/hour/);

    const second = { sessionID: "ses_a", attempt: 2, error: { status: 429, message: "rate limit" } };
    await env.hook(second);
    assert.deepEqual(second.decision, { retry: false });
    assert.equal(ctl.spawns.length, 0);
  } finally {
    await env.cleanup();
  }
});

test("retry hook: a pace wait longer than the retry ceiling stops retrying", async () => {
  const port = await listen();
  const now = Date.now();
  const rotations = Array.from({ length: 30 }, (_, i) => ({ at: iso(now - 5 * 60 * 1000 + i * 1000), to: "104.28.1." + i, reason: "limit" }));
  const env = await makeEnv(warpState({ ip: "104.28.1.10", port, rotations }));
  try {
    const event = { sessionID: "ses_b", attempt: 1, error: { status: 429, message: "rate limit" } };
    await env.hook(event);
    assert.deepEqual(event.decision, { retry: false });
    assert.equal(ctl.spawns.length, 0);
    const s = await env.readState();
    assert.equal(s.rotations.length, 30);
    assert.match(s.lastError, /rotation paced: hourly cap 30\/hour/);
  } finally {
    await env.cleanup();
  }
});

test("retry hook: rotates when pacing allows, burns the old exit, and dedupes the same session", async () => {
  const port = await listen();
  const env = await makeEnv(warpState({ ip: "104.28.1.10", port }));
  try {
    ctl.warpQueue = ["104.28.1.20"];
    const event = { sessionID: "ses_c", attempt: 1, error: { status: 429, message: "rate limit" } };
    await env.hook(event);
    assert.deepEqual(event.decision, { retry: true, delay: 4000 });
    let s = await env.readState();
    assert.equal(s.warp.ip, "104.28.1.20");
    assert.equal(s.rotations.length, 1);
    assert.equal(s.rotations[0].reason, "limit");
    assert.equal(s.rotations[0].attempts, 1);
    assert.equal(s.burnedIps.length, 1);
    assert.equal(s.burnedIps[0].ip, "104.28.1.10");
    assert.equal(s.burnedIps[0].reason, "limit");
    assert.equal(s.lastError, null);

    // helper is alive on the test port; the next limit inside 30s stops retrying
    s.appliedProxy = { enabled: true, url: "http://127.0.0.1:" + port };
    await env.writeState(s);
    const second = { sessionID: "ses_c", attempt: 2, error: { status: 429, message: "rate limit" } };
    await env.hook(second);
    assert.deepEqual(second.decision, { retry: false });
    const after = await env.readState();
    assert.equal(after.rotations.length, 1);
    assert.equal(ctl.spawns.length, 1);
  } finally {
    await env.cleanup();
  }
});

test("retry hook: auto-heal accepts the same exit IP and does not burn it", async () => {
  const port = await listen();
  const env = await makeEnv(warpState({ ip: "104.28.1.10", port }));
  await closeListeners();
  try {
    ctl.warpQueue = ["104.28.1.10"]; // same IP after restart is fine for a heal
    const event = { sessionID: "ses_d", attempt: 1, error: { status: 503, message: "proxy upstream failed" } };
    await env.hook(event);
    assert.deepEqual(event.decision, { retry: true, delay: 3000 });
    const s = await env.readState();
    assert.equal(s.warp.ip, "104.28.1.10");
    assert.equal(s.rotations.length, 1);
    assert.equal(s.rotations[0].reason, "auto-heal");
    assert.equal(s.rotations[0].changed, false);
    assert.equal(s.burnedIps.length, 0);
    assert.equal(s.lastError, null);
  } finally {
    await env.cleanup();
  }
});

test("retry hook: rotation that never yields a fresh exit fails open and reports the attempt count", async () => {
  const port = await listen();
  const env = await makeEnv(warpState({ ip: "104.28.1.10", port }));
  try {
    ctl.warpQueue = ["104.28.1.10", "104.28.1.10", "104.28.1.10", "104.28.1.10"];
    const event = { sessionID: "ses_e", attempt: 1, error: { status: 429, message: "rate limit" } };
    await env.hook(event);
    assert.deepEqual(event.decision, { retry: true, delay: 3000 });
    const s = await env.readState();
    assert.equal(s.warp.ip, "104.28.1.10");
    assert.match(s.lastError, /auto-rotate on limit failed: warp rotation gave up after 4 attempts: same exit IP as before/);
    assert.equal(s.rotations.length, 0);
    assert.equal(ctl.spawns.length, 4);
  } finally {
    await env.cleanup();
  }
});

test("manual rotate ignores adaptive pacing", async () => {
  const port = await listen();
  const now = Date.now();
  const rotations = Array.from({ length: 30 }, (_, i) => ({ at: iso(now - 4 * 60 * 1000 + i * 1000), to: "104.28.1." + i, reason: "limit" }));
  const env = await makeEnv(warpState({ ip: "104.28.1.10", port, rotations }));
  try {
    ctl.warpQueue = ["104.28.1.77"];
    const out = await env.cmd("rotate");
    assert.match(out, /104\.28\.1\.77/);
    const s = await env.readState();
    assert.equal(s.warp.ip, "104.28.1.77");
    assert.equal(s.rotations.length, 31);
  } finally {
    await env.cleanup();
  }
});

test("reset burned clears the list so previously rejected exits are accepted again", async () => {
  const port = await listen();
  const now = Date.now();
  const env = await makeEnv(warpState({
    ip: "104.28.1.10",
    port,
    rotations: [{ at: iso(now - 10_000), to: "104.28.1.10", reason: "manual" }],
    burnedIps: [
      { ip: "104.28.1.99", at: iso(now - 1000), reason: "limit" },
      { ip: "2a09:bac5:1:2::1", at: iso(now - 2000), reason: "manual" },
    ],
  }));
  try {
    const out = await env.cmd("reset");
    assert.match(out, /Burned IP list cleared \(2 entries removed\)\. Rotation history and pacing are unchanged\./);
    let s = await env.readState();
    assert.equal(s.burnedIps.length, 0);
    assert.equal(s.rotations.length, 1);
    assert.equal(s.warp.ip, "104.28.1.10");
    assert.equal(ctl.spawns.length, 0, "reset must not start a helper");
    assert.equal(ctl.kills.length, 0, "reset must not kill a helper");

    // the exit that was burned before is accepted again as a fresh candidate
    ctl.warpQueue = ["104.28.1.99"];
    const rotated = await env.cmd("rotate");
    assert.match(rotated, /Rotated warp/);
    assert.match(rotated, /104\.28\.1\.99/);
    s = await env.readState();
    assert.equal(s.warp.ip, "104.28.1.99");
    assert.equal(s.rotations.length, 2);
    assert.equal(s.burnedIps.length, 1);
    assert.equal(s.burnedIps[0].ip, "104.28.1.10");

    const one = await env.cmd("reset burned");
    assert.match(one, /Burned IP list cleared \(1 entry removed\)\./);
    const empty = await env.cmd("reset");
    assert.match(empty, /Burned IP list is already empty\./);

    const bad = await env.cmd("reset rotations");
    assert.match(bad, /reset failed/);
    assert.match(bad, /unknown reset target rotations \(use: burned\)/);
  } finally {
    await env.cleanup();
  }
});

test("status reports pacing and active burned IPs, and loadState prunes expired entries", async () => {
  const now = Date.now();
  const env = await makeEnv({
    mode: "direct",
    nineRouter: { baseUrl: "http://127.0.0.1:20128", password: "" },
    warp: { pid: null, ip: "104.28.1.10", rotatedAt: iso() },
    tor: { pid: null, ip: null, rotatedAt: null },
    rotations: [{ at: iso(now - 10_000), to: "104.28.1.10", reason: "limit" }],
    burnedIps: [
      { ip: "104.28.1.10", at: iso(now - 1000), reason: "limit" },
      { ip: "104.28.9.9", at: iso(now - 30 * HOUR), reason: "old" },
    ],
    lastVerify: null,
    lastError: null,
    appliedProxy: { enabled: false },
  });
  try {
    const out = await env.cmd("status");
    assert.match(out, /rotations last hour: 1 \/ 30/);
    assert.match(out, /pacing: ready/);
    assert.match(out, /burned IPs active: 1 \/ 200 \(TTL 24h\)/);
  } finally {
    await env.cleanup();
  }
});

test("corrupt or partial state is tolerated by status and the retry hook", async () => {
  const env = await makeEnv({
    mode: "garbage",
    nineRouter: null,
    warp: null,
    tor: { port: "not-a-port" },
    rotations: "bad",
    burnedIps: "bad",
  });
  try {
    const out = await env.cmd("status");
    assert.match(out, /mode: `direct`/);
    assert.doesNotMatch(out, /failed/);
    assert.match(out, /9router: http:\/\/127\.0\.0\.1:20128/);
    assert.match(out, /rotations last hour: 0 \/ 30/);
    assert.match(out, /burned IPs active: 0 \/ 200/);
    const event = { sessionID: "ses_corrupt", attempt: 1, error: { status: 429, message: "rate limit" } };
    await env.hook(event);
    assert.deepEqual(event.decision, { retry: true, delay: 3000 });
  } finally {
    await env.cleanup();
  }
});

test("retry hook: a failed rotation still spends the 30s retry slot (no rotation storm)", async () => {
  const port = await listen();
  const env = await makeEnv(warpState({ ip: "104.28.1.10", port }));
  try {
    ctl.warpQueue = ["104.28.1.10", "104.28.1.10", "104.28.1.10", "104.28.1.10"];
    const first = { sessionID: "ses_spin", attempt: 1, error: { status: 429, message: "rate limit" } };
    await env.hook(first);
    assert.deepEqual(first.decision, { retry: true, delay: 3000 });
    assert.equal(ctl.spawns.length, 4);

    const second = { sessionID: "ses_spin", attempt: 2, error: { status: 429, message: "rate limit" } };
    await env.hook(second);
    assert.deepEqual(second.decision, { retry: false });
    assert.equal(ctl.spawns.length, 4, "no second rotation burst inside the 30s window");
    assert.equal(ctl.wgcfRegisters, 4);
  } finally {
    await env.cleanup();
  }
});

test("retry hook: a failing auto-heal is attempted at most once per 30s per session", async () => {
  const port = await listen();
  const env = await makeEnv(warpState({ ip: "104.28.1.10", port }));
  await closeListeners();
  try {
    await fsp.writeFile(path.join(env.root, "tools", "bin", "wgcf.exe"), "corrupted");
    const e1 = { sessionID: "ses_heal", attempt: 1, error: { status: 503, message: "proxy upstream failed" } };
    await env.hook(e1);
    assert.deepEqual(e1.decision, { retry: true, delay: 3000 });
    const e2 = { sessionID: "ses_heal", attempt: 2, error: { status: 503, message: "proxy upstream failed" } };
    await env.hook(e2);
    assert.deepEqual(e2.decision, { retry: true, delay: 3000 });
    assert.equal(ctl.spawns.length, 0);
    const logText = await fsp.readFile(path.join(env.netDir, "hook-debug.log"), "utf8");
    assert.equal((logText.match(/auto-heal failed:/g) || []).length, 1);
    assert.match(logText, /auto-heal skipped: heal attempted less than 30s ago/);
  } finally {
    await env.cleanup();
  }
});

test("concurrent paced hooks keep state.json valid and leave no temp files", async () => {
  const port = await listen();
  const now = Date.now();
  const rotations = [0, 1, 2].map((i) => ({ at: iso(now - 10_000 - (2 - i) * 100), to: "104.28.1." + (i + 1), reason: "limit" }));
  const env = await makeEnv(warpState({ ip: "104.28.1.10", port, rotations }));
  try {
    const events = Array.from({ length: 6 }, (_, i) => ({
      sessionID: "ses_par_" + i,
      attempt: 1,
      error: { status: 429, message: "rate limit" },
    }));
    await Promise.all(events.map((e) => env.hook(e)));
    for (const e of events) assert.equal(e.decision.retry, true);
    const s = await env.readState();
    assert.equal(s.rotations.length, 3);
    assert.match(s.lastError, /rotation paced: cooldown after 3 rotations\/hour/);
    const leftovers = (await fsp.readdir(env.netDir)).filter((f) => f.endsWith(".tmp"));
    assert.deepEqual(leftovers, []);
    assert.equal(ctl.spawns.length, 0);
  } finally {
    await env.cleanup();
  }
});

test("concurrent unpaced hooks serialize rotation and pacing", async () => {
  const port = await listen();
  // After the first rotation the plugin points at the fixed WARP port (25344)
  // and the next hook checks liveness there. Stand in for wireproxy when it is
  // not running, so this test does not depend on the machine's live state.
  try {
    await listen(25344);
  } catch (e) {
    if (e.code !== "EADDRINUSE") throw e;
  }
  const now = Date.now();
  const rotations = [0, 1].map((i) => ({ at: iso(now - 10_000 - (1 - i) * 100), to: "104.28.1." + (i + 1), reason: "limit" }));
  const env = await makeEnv(warpState({ ip: "104.28.1.10", port, rotations }));
  try {
    ctl.warpQueue = ["104.28.1.20"];
    const events = Array.from({ length: 4 }, (_, i) => ({
      sessionID: "ses_lock_" + i,
      attempt: 1,
      error: { status: 429, message: "rate limit" },
    }));
    await Promise.all(events.map((e) => env.hook(e)));
    // Below 3 rotations/hour the first hook rotates; the rest re-check state under
    // the lock, see 3 rotations and are paced instead of rotating in parallel.
    assert.equal(ctl.spawns.length, 1);
    assert.equal(ctl.wgcfRegisters, 1);
    const s = await env.readState();
    assert.equal(s.rotations.length, 3);
    assert.equal(s.warp.ip, "104.28.1.20");
    assert.equal(events.filter((e) => e.decision.delay === 4000).length, 1);
    const paced = events.filter((e) => e.decision.delay > 4000);
    assert.equal(paced.length, 3);
    for (const e of paced) assert.equal(e.decision.retry, true);
    assert.match(s.lastError, /rotation paced: cooldown after 3 rotations\/hour/);
  } finally {
    await env.cleanup();
  }
});
