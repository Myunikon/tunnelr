#!/usr/bin/env node
// Tunnelr CLI — the same engine the OpenCode plugin uses, callable from a
// terminal. Works outside OpenCode:
//
//   tunnelr status
//   tunnelr setup warp
//   tunnelr rotate
//   tunnelr off
//
// Data root: --root <dir>, else $TUNNELR_ROOT, else
// ~/.config/opencode/tunnelr (the folder the global OpenCode plugin uses), so
// CLI and plugin share state and helpers.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { createCore, resolveCliRoot } from "./core.js";

const HERE = fileURLToPath(import.meta.url);
const PKG = JSON.parse(fs.readFileSync(path.join(path.dirname(HERE), "package.json"), "utf8"));

export const USAGE = `Tunnelr ${PKG.version} — global egress layer for OpenCode

Usage:
  tunnelr [status]              Show mode, exit IPs, pacing, helper state and 9router settings
  tunnelr data                  Doctor: helpers installed + SHA-256, state file, status
  tunnelr setup [warp|tor]     Download/verify helpers, verify an exit and enable a mode (default: warp)
  tunnelr on [warp|tor]        Turn on a mode and verify the exit IP
  tunnelr rotate               Rotate the exit identity now (new WARP identity or new Tor circuit)
  tunnelr off                  Stop helpers and disable the 9router outbound proxy
  tunnelr reset [burned]       Clear the burned IP list so rejected exits can be used again
  tunnelr help                 Show this help
  tunnelr version              Show the version

Options:
  -h, --help                     Show this help
  -v, --version                  Show the version
      --root <dir>              Data root (default: $TUNNELR_ROOT or ~/.config/opencode/tunnelr)

Environment:
  TUNNELR_ROOT                  Data root when --root is not given
  OPENCODE_KU_9ROUTER_PASSWORD 9router password override (else state file, else 123456)

Inside an OpenCode session the same commands are available as /tunnelr (alias /network).
`;

export async function runCli(argv = process.argv.slice(2), {
  stdout = process.stdout,
  stderr = process.stderr,
  env = process.env,
} = {}) {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      options: {
        help: { type: "boolean", short: "h" },
        version: { type: "boolean", short: "v" },
        root: { type: "string" },
      },
      allowPositionals: true,
      strict: true,
    });
  } catch (e) {
    stderr.write("tunnelr: " + (e.message || e) + "\n\n" + USAGE);
    return 2;
  }
  const { values, positionals } = parsed;
  const first = (positionals[0] || "").toLowerCase();
  if (values.help || first === "help") {
    stdout.write(USAGE);
    return 0;
  }
  if (values.version || first === "version") {
    stdout.write("tunnelr " + PKG.version + "\n");
    return 0;
  }

  const root = resolveCliRoot({ root: values.root, env });
  const core = await createCore({
    root,
    env,
    log: (...a) => stderr.write("[tunnelr] " + a.join(" ") + "\n"),
  });
  const result = await core.runCommand(positionals.join(" "), { label: "tunnelr", plain: true });
  const text = result.text.endsWith("\n") ? result.text : result.text + "\n";
  if (result.ok) {
    stdout.write(text);
  } else {
    stderr.write(text);
  }
  return result.ok ? 0 : 1;
}

function normalizePath(p) {
  const resolved = path.resolve(p);
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function isMainModule() {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return normalizePath(fs.realpathSync(entry)) === normalizePath(fs.realpathSync(HERE));
  } catch {
    return false;
  }
}

if (isMainModule()) {
  runCli()
    .then((code) => { process.exitCode = code; })
    .catch((e) => {
      process.stderr.write("tunnelr: " + (e && e.stack ? e.stack : String(e)) + "\n");
      process.exitCode = 1;
    });
}
