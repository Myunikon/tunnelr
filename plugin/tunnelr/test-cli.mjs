// Tunnelr CLI test harness.
//
// Drives cli.js both in-process (runCli with captured streams, stubbed fetch)
// and as a real child process (`node cli.js ...`) against temporary data roots.
// No helper binary is spawned and no network call leaves the machine.
//
//   node plugin/tunnelr/test-cli.mjs      (from the repo root)
//   npm run test:cli                      (inside plugin/tunnelr/)
//
import { test, mock, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import crypto from "node:crypto";
import { spawnSync } from "node:child_process"; // real one, kept for the child-process test
import { fileURLToPath } from "node:url";

// ---- mocked child_process for the in-process CLI tests --------------------
// cli.js is imported after mock.module(), so its core.js gets these mocks:
// no helper binary is spawned, no port is killed and no network call leaves
// the machine. The static spawnSync above stays real for the subprocess test.
const ctl = { warpQueue: [], spawns: [], kills: [] };
function resetCtl() {
  ctl.warpQueue = [];
  ctl.spawns = [];
  ctl.kills = [];
}
function mockSpawnSync(exe, args = [], opts = {}) {
  const name = path.basename(String(exe)).toLowerCase();
  if (name === "curl.exe") {
    const url = args[args.length - 1] || "";
    if (url.includes("cdn-cgi/trace")) {
      // startWireproxy probes with --max-time 8; verifyWarp uses --max-time 25.
      const probe = args.includes("8");
      const ip = probe ? "198.51.100.1" : (ctl.warpQueue.shift() || "198.51.100.250");
      return { status: 0, stdout: "ip=" + ip + "\nwarp=on\n", stderr: "" };
    }
    return { status: 0, stdout: "", stderr: "" };
  }
  if (name === "wgcf.exe") {
    if (args.includes("generate")) {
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
  if (name === "taskkill") { ctl.kills.push([...args]); return { status: 0, stdout: "", stderr: "" }; }
  return { status: 0, stdout: "", stderr: "" };
}
function mockSpawn(exe, args = []) {
  const child = { pid: 90000 + ctl.spawns.length, on() {}, unref() {} };
  ctl.spawns.push({ exe: String(exe), args: [...args], pid: child.pid });
  return child;
}
mock.module("node:child_process", { exports: { spawn: mockSpawn, spawnSync: mockSpawnSync } });

const CLI_PATH = fileURLToPath(new URL("./cli.js", import.meta.url));
const PKG = JSON.parse(fs.readFileSync(new URL("./package.json", import.meta.url), "utf8"));
const { runCli, USAGE } = await import(new URL("./cli.js", import.meta.url).href);

const realFetch = globalThis.fetch;
const sha256 = (text) => crypto.createHash("sha256").update(Buffer.from(text, "utf8")).digest("hex");

let fetchPatches = [];
globalThis.fetch = async (url, init = {}) => {
  const u = String(url);
  const patched = fetchPatches.find((p) => u.startsWith(p.baseUrl));
  if (!patched) throw new Error("unexpected fetch " + u);
  if (u.endsWith("/api/auth/login")) {
    const headers = new Headers();
    headers.append("set-cookie", "sid=test; Path=/");
    return new Response("", { status: 200, headers });
  }
  if (init.method === "PATCH") {
    patched.patches.push(JSON.parse(init.body));
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  }
  return new Response(JSON.stringify({ outboundProxyEnabled: true, outboundProxyUrl: "http://127.0.0.1:25344" }), { status: 200 });
};

function capture() {
  let out = "";
  let err = "";
  return {
    stdout: { write: (s) => { out += s; return true; } },
    stderr: { write: (s) => { err += s; return true; } },
    get out() { return out; },
    get err() { return err; },
  };
}

async function makeRoot({ state = null, manifest = null, files = {} } = {}) {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), "tunnelr-cli-test-"));
  const netDir = path.join(root, "network");
  const binDir = path.join(root, "tools", "bin");
  await fsp.mkdir(netDir, { recursive: true });
  await fsp.mkdir(binDir, { recursive: true });
  for (const [rel, content] of Object.entries(files)) {
    const p = path.join(binDir, rel);
    await fsp.mkdir(path.dirname(p), { recursive: true });
    await fsp.writeFile(p, content);
  }
  if (manifest) {
    await fsp.writeFile(path.join(root, "tools", "manifest.json"), JSON.stringify({ helpers: manifest }, null, 2));
  }
  if (state) {
    await fsp.writeFile(path.join(netDir, "state.json"), JSON.stringify(state, null, 2));
  }
  return {
    root,
    netDir,
    binDir,
    statePath: path.join(netDir, "state.json"),
    readState: async () => JSON.parse(await fsp.readFile(path.join(netDir, "state.json"), "utf8")),
    cleanup: async () => fsp.rm(root, { recursive: true, force: true }),
  };
}

function baseState(overrides = {}) {
  return {
    mode: "direct",
    nineRouter: { baseUrl: "http://127.0.0.1:20128", password: "" },
    warp: { pid: null, ip: null, rotatedAt: null },
    tor: { pid: null, ip: null, rotatedAt: null },
    rotations: [],
    burnedIps: [],
    lastVerify: null,
    lastError: null,
    appliedProxy: { enabled: false },
    ...overrides,
  };
}

async function closedPort() {
  const srv = net.createServer();
  await new Promise((res, rej) => { srv.once("error", rej); srv.listen(0, "127.0.0.1", res); });
  const port = srv.address().port;
  await new Promise((res) => srv.close(res));
  return port;
}

test("help and version work without touching a data root", async () => {
  const root = path.join(os.tmpdir(), "tunnelr-cli-never-created-" + Date.now());
  const cap = capture();
  assert.equal(await runCli(["--help", "--root", root], { stdout: cap.stdout, stderr: cap.stderr, env: {} }), 0);
  assert.equal(cap.out, USAGE);
  assert.match(cap.out, /tunnelr setup \[warp\|tor\]/);
  assert.match(cap.out, /tunnelr reset \[burned\]/);
  assert.match(cap.out, /TUNNELR_ROOT/);
  assert.equal(fs.existsSync(root), false, "help must not create the data root");

  const capV = capture();
  assert.equal(await runCli(["-v"], { stdout: capV.stdout, stderr: capV.stderr, env: {} }), 0);
  assert.equal(capV.out, "tunnelr " + PKG.version + "\n");
  assert.equal(capV.err, "");
});

test("status prints plain text (no Markdown) for the state at --root", async () => {
  const env = await makeRoot({
    state: baseState({
      mode: "warp",
      warp: { pid: 111, ip: "104.28.1.10", rotatedAt: "2026-12-31T00:00:00.000Z" },
      appliedProxy: { enabled: true, url: "http://127.0.0.1:25344" },
    }),
  });
  fetchPatches = [{ baseUrl: "http://127.0.0.1:20128", patches: [] }];
  try {
    const cap = capture();
    const code = await runCli(["status", "--root", env.root], { stdout: cap.stdout, stderr: cap.stderr, env: {} });
    assert.equal(code, 0);
    assert.equal(cap.err, "");
    assert.match(cap.out, /^Tunnelr — mode: warp/);
    assert.match(cap.out, /WARP exit: 104\.28\.1\.10/);
    assert.match(cap.out, /9router outboundProxyEnabled: true/);
    assert.doesNotMatch(cap.out, /\*\*|`/);
    // status is read-only: the state file is not rewritten
    const s = await env.readState();
    assert.equal(s.mode, "warp");
    assert.equal(s.warp.ip, "104.28.1.10");
  } finally {
    fetchPatches = [];
    await env.cleanup();
  }
});

test("status tolerates an unreachable 9router and still reports direct mode", async () => {
  const env = await makeRoot();
  const port = await closedPort();
  await fsp.writeFile(env.statePath, JSON.stringify(baseState({ nineRouter: { baseUrl: "http://127.0.0.1:" + port, password: "" } }), null, 2));
  try {
    const cap = capture();
    const code = await runCli(["--root", env.root], { stdout: cap.stdout, stderr: cap.stderr, env: {} });
    assert.equal(code, 0);
    assert.match(cap.out, /^Tunnelr — mode: direct/);
    assert.match(cap.out, /9router unreachable:/);
  } finally {
    await env.cleanup();
  }
});

test("data runs the doctor check with helper hash verification", async () => {
  const wgcf = "dummy-wgcf";
  const env = await makeRoot({
    state: baseState(),
    files: { "wgcf.exe": wgcf, "wireproxy.exe": "tampered-wireproxy" },
    manifest: {
      wgcf: { version: "test", url: "https://invalid/wgcf", sha256: sha256(wgcf), bin: "wgcf.exe", archive: "none" },
      wireproxy: { version: "test", url: "https://invalid/wireproxy", sha256: "unused", binSha256: sha256("dummy-wireproxy"), bin: "wireproxy.exe", archive: "tar.gz" },
      tor: { version: "test", url: "https://invalid/tor", sha256: "unused", binSha256: sha256("dummy-tor"), bin: "tor/tor.exe", archive: "tar.gz" },
    },
  });
  try {
    const cap = capture();
    const code = await runCli(["data", "--root", env.root], { stdout: cap.stdout, stderr: cap.stderr, env: {} });
    assert.equal(code, 0);
    assert.match(cap.out, /^Tunnelr doctor/);
    assert.match(cap.out, /- wgcf test: installed, sha256 OK/);
    assert.match(cap.out, /- wireproxy test: installed, SHA MISMATCH/);
    assert.match(cap.out, /- tor test: not installed/);
    assert.match(cap.out, /- state: .*state\.json/);
    assert.match(cap.out, /- mode: direct/);
    assert.doesNotMatch(cap.out, /\*\*|`/);
  } finally {
    await env.cleanup();
  }
});

test("TUNNELR_ROOT selects the data root and --root wins over it", async () => {
  const a = await makeRoot({ state: baseState({ warp: { pid: null, ip: "104.28.1.1", rotatedAt: null } }) });
  const b = await makeRoot({ state: baseState({ warp: { pid: null, ip: "104.28.1.2", rotatedAt: null } }) });
  try {
    const capA = capture();
    assert.equal(await runCli(["status"], { stdout: capA.stdout, stderr: capA.stderr, env: { TUNNELR_ROOT: a.root } }), 0);
    assert.match(capA.out, /WARP exit: 104\.28\.1\.1/);

    const capB = capture();
    assert.equal(await runCli(["status", "--root", b.root], { stdout: capB.stdout, stderr: capB.stderr, env: { TUNNELR_ROOT: a.root } }), 0);
    assert.match(capB.out, /WARP exit: 104\.28\.1\.2/);
  } finally {
    await a.cleanup();
    await b.cleanup();
  }
});

test("off disables the 9router outbound proxy and saves the state", async () => {
  const env = await makeRoot({
    state: baseState({
      mode: "warp",
      warp: { pid: null, ip: "104.28.1.10", rotatedAt: null },
      appliedProxy: { enabled: true, url: "http://127.0.0.1:25344" },
    }),
  });
  const patch = { baseUrl: "http://127.0.0.1:20128", patches: [] };
  fetchPatches = [patch];
  try {
    const cap = capture();
    const code = await runCli(["off", "--root", env.root], { stdout: cap.stdout, stderr: cap.stderr, env: {} });
    assert.equal(code, 0);
    assert.equal(cap.err, "");
    assert.match(cap.out, /Network OFF → mode direct, 9router outbound proxy disabled\./);
    assert.deepEqual(patch.patches, [{ outboundProxyEnabled: false }]);
    const s = await env.readState();
    assert.equal(s.mode, "direct");
    assert.deepEqual(s.appliedProxy, { enabled: false });
  } finally {
    fetchPatches = [];
    await env.cleanup();
  }
});

test("reset burned clears the burned list without contacting 9router", async () => {
  const port = await closedPort();
  const now = Date.now();
  const env = await makeRoot({
    state: baseState({
      mode: "warp",
      warp: { pid: null, ip: "104.28.1.10", rotatedAt: new Date(now).toISOString() },
      rotations: [{ at: new Date(now - 1000).toISOString(), to: "104.28.1.10", reason: "manual" }],
      burnedIps: [
        { ip: "104.28.217.187", at: new Date(now - 2000).toISOString(), reason: "limit" },
        { ip: "104.28.217.188", at: new Date(now - 1000).toISOString(), reason: "limit" },
      ],
      nineRouter: { baseUrl: "http://127.0.0.1:" + port, password: "" },
      appliedProxy: { enabled: true, url: "http://127.0.0.1:25344" },
    }),
  });
  fetchPatches = []; // any fetch would throw "unexpected fetch"
  try {
    const cap = capture();
    const code = await runCli(["reset", "--root", env.root], { stdout: cap.stdout, stderr: cap.stderr, env: {} });
    assert.equal(code, 0, cap.err);
    assert.equal(cap.err, "");
    assert.equal(cap.out, "Burned IP list cleared (2 entries removed). Rotation history and pacing are unchanged.\n");
    assert.doesNotMatch(cap.out, /\*\*|`/);
    const s = await env.readState();
    assert.deepEqual(s.burnedIps, []);
    assert.equal(s.rotations.length, 1);
    assert.equal(s.mode, "warp");
    assert.equal(s.warp.ip, "104.28.1.10");
    assert.equal(ctl.spawns.length, 0);
    assert.equal(ctl.kills.length, 0);

    const cap2 = capture();
    const code2 = await runCli(["reset", "burned", "--root", env.root], { stdout: cap2.stdout, stderr: cap2.stderr, env: {} });
    assert.equal(code2, 0, cap2.err);
    assert.equal(cap2.out, "Burned IP list is already empty.\n");

    const cap3 = capture();
    const code3 = await runCli(["reset", "rotations", "--root", env.root], { stdout: cap3.stdout, stderr: cap3.stderr, env: {} });
    assert.equal(code3, 1);
    assert.equal(cap3.out, "");
    assert.match(cap3.err, /tunnelr reset failed: unknown reset target rotations \(use: burned\)/);
  } finally {
    await env.cleanup();
  }
});

test("unknown commands and bad options exit non-zero with a message", async () => {
  const env = await makeRoot({ state: baseState() });
  try {
    const cap = capture();
    const code = await runCli(["bogus", "--root", env.root], { stdout: cap.stdout, stderr: cap.stderr, env: {} });
    assert.equal(code, 1);
    assert.equal(cap.out, "");
    assert.match(cap.err, /Unknown tunnelr subcommand bogus/);
    assert.match(cap.err, /status \| data \| rotate \| setup warp\|tor \| on \[warp\|tor\] \| off \| reset \[burned\]/);

    const cap2 = capture();
    const code2 = await runCli(["setup", "socks9", "--root", env.root], { stdout: cap2.stdout, stderr: cap2.stderr, env: {} });
    assert.equal(code2, 1);
    assert.match(cap2.err, /tunnelr setup failed: unknown mode socks9/);
    assert.equal((await env.readState()).lastError, "unknown mode socks9 (use: warp | tor)");

    const cap3 = capture();
    const code3 = await runCli(["--root"], { stdout: cap3.stdout, stderr: cap3.stderr, env: {} });
    assert.equal(code3, 2);
    assert.match(cap3.err, /^tunnelr: /);
    assert.match(cap3.err, /Usage:/);
  } finally {
    await env.cleanup();
  }
});

const WGCF = "dummy-wgcf";
const WIREPROXY = "dummy-wireproxy";
const TOR = "dummy-tor";
function testManifest() {
  return {
    wireproxy: { version: "test", url: "https://invalid/wireproxy", sha256: "unused", binSha256: sha256(WIREPROXY), bin: "wireproxy.exe", archive: "tar.gz" },
    wgcf: { version: "test", url: "https://invalid/wgcf", sha256: sha256(WGCF), bin: "wgcf.exe", archive: "none" },
    tor: { version: "test", url: "https://invalid/tor", sha256: "unused", binSha256: sha256(TOR), bin: "tor/tor.exe", archive: "tar.gz" },
  };
}

test("setup warp verifies helpers, rotates to a fresh exit and enables 9router", async () => {
  resetCtl();
  const env = await makeRoot({
    state: baseState(),
    files: { "wgcf.exe": WGCF, "wireproxy.exe": WIREPROXY, "tor/tor.exe": TOR },
    manifest: testManifest(),
  });
  const patch = { baseUrl: "http://127.0.0.1:20128", patches: [] };
  fetchPatches = [patch];
  ctl.warpQueue = ["104.28.1.20"];
  try {
    const cap = capture();
    const code = await runCli(["setup", "warp", "--root", env.root], { stdout: cap.stdout, stderr: cap.stderr, env: {} });
    assert.equal(code, 0, cap.err);
    assert.equal(cap.err, "");
    assert.match(cap.out, /^Setup warp OK → exit 104\.28\.1\.20\./);
    assert.doesNotMatch(cap.out, /\*\*|`/);
    assert.deepEqual(patch.patches, [{
      outboundProxyEnabled: true,
      outboundProxyUrl: "http://127.0.0.1:25344",
      outboundNoProxy: "localhost,127.0.0.1,::1",
    }]);
    const s = await env.readState();
    assert.equal(s.mode, "warp");
    assert.equal(s.warp.ip, "104.28.1.20");
    assert.equal(s.lastError, null);
    assert.equal(s.rotations.length, 1);
    assert.equal(s.rotations[0].reason, "setup");
    assert.equal(ctl.spawns.length, 1);
    assert.match(ctl.spawns[0].exe, /wireproxy\.exe$/);
    assert.ok(fs.existsSync(path.join(env.netDir, "wireproxy.conf")));
  } finally {
    fetchPatches = [];
    await env.cleanup();
  }
});

test("rotate rejects the same exit, retries and records the old one as burned", async () => {
  resetCtl();
  const env = await makeRoot({
    state: baseState({
      mode: "warp",
      warp: { pid: 111, ip: "104.28.1.10", rotatedAt: "2026-12-31T00:00:00.000Z" },
      appliedProxy: { enabled: true, url: "http://127.0.0.1:25344" },
    }),
    files: { "wgcf.exe": WGCF, "wireproxy.exe": WIREPROXY },
    manifest: testManifest(),
  });
  const patch = { baseUrl: "http://127.0.0.1:20128", patches: [] };
  fetchPatches = [patch];
  ctl.warpQueue = ["104.28.1.10", "104.28.1.11"]; // first candidate rejected as same exit
  try {
    const cap = capture();
    const code = await runCli(["rotate", "--root", env.root], { stdout: cap.stdout, stderr: cap.stderr, env: {} });
    assert.equal(code, 0, cap.err);
    assert.equal(cap.err, "");
    assert.match(cap.out, /^Rotated warp → exit 104\.28\.1\.11 \(warp=on, 2 attempts\)\./);
    const s = await env.readState();
    assert.equal(s.warp.ip, "104.28.1.11");
    assert.equal(s.burnedIps.length, 1);
    assert.equal(s.burnedIps[0].ip, "104.28.1.10");
    assert.equal(s.rotations[0].attempts, 2);
    assert.equal(s.lastError, null);
    assert.ok(ctl.kills.length >= 1, "previous tracked helper is stopped by pid");
  } finally {
    fetchPatches = [];
    await env.cleanup();
  }
});

test("setup fails with exit 1 and records lastError when the helper cannot be verified", async () => {
  resetCtl();
  const env = await makeRoot({ state: baseState() });
  try {
    const cap = capture();
    const code = await runCli(["setup", "warp", "--root", env.root], { stdout: cap.stdout, stderr: cap.stderr, env: {} });
    assert.equal(code, 1);
    assert.equal(cap.out, "");
    assert.match(cap.err, /tunnelr setup failed:/);
    const s = await env.readState();
    assert.equal(s.mode, "direct");
    assert.ok(s.lastError, "lastError is saved");
  } finally {
    await env.cleanup();
  }
});

test("real process: `node cli.js status --root <dir>` works and exits 0; bad subcommand exits 1", async () => {
  const port = await closedPort();
  const env = await makeRoot({ state: baseState({ nineRouter: { baseUrl: "http://127.0.0.1:" + port, password: "" } }) });
  try {
    const status = spawnSync(process.execPath, [CLI_PATH, "status", "--root", env.root], { encoding: "utf8", timeout: 60000 });
    assert.equal(status.status, 0, status.stderr);
    assert.match(status.stdout, /^Tunnelr — mode: direct/);
    assert.match(status.stdout, /- 9router: http:\/\/127\.0\.0\.1:/);
    assert.equal(status.stderr, "");

    const viaEnv = spawnSync(process.execPath, [CLI_PATH, "status"], {
      encoding: "utf8",
      timeout: 60000,
      env: { ...process.env, TUNNELR_ROOT: env.root },
    });
    assert.equal(viaEnv.status, 0, viaEnv.stderr);
    assert.match(viaEnv.stdout, /^Tunnelr — mode: direct/);

    const bad = spawnSync(process.execPath, [CLI_PATH, "nope", "--root", env.root], { encoding: "utf8", timeout: 60000 });
    assert.equal(bad.status, 1);
    assert.equal(bad.stdout, "");
    assert.match(bad.stderr, /Unknown tunnelr subcommand nope/);

    const help = spawnSync(process.execPath, [CLI_PATH, "--help"], { encoding: "utf8", timeout: 60000 });
    assert.equal(help.status, 0);
    assert.match(help.stdout, /Usage:/);
    assert.match(help.stdout, /tunnelr rotate/);
    assert.match(help.stdout, /tunnelr reset \[burned\]/);
  } finally {
    await env.cleanup();
  }
});

after(() => {
  globalThis.fetch = realFetch;
});
