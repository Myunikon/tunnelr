// Tunnelr — global "unlimited" egress layer for OpenCode: WARP primary, Tor
// fallback, auto-rotate on limit, self-heal on dead helpers.
//
// The engine (state, helpers, WARP/Tor, 9router, command runner) lives in
// core.js so the same code also powers the standalone CLI (cli.js). This file
// is the OpenCode plugin surface: it resolves the data root, registers the
// /tunnelr (+ /network) command and the retry hook, and runs startup self-heal.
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

import path from "node:path";
import { writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import {
  createCore,
  resolvePluginRoot,
  LIMIT_RE,
  MAX_PACED_RETRY_MS,
  rotationPacing,
  formatWait,
} from "./core.js";

// Pure helpers stay re-exported from the plugin entry point so existing imports
// (plugin/tunnelr/test.mjs and any consumer) keep working unchanged.
export {
  HOURLY_ROTATION_CAP,
  ROTATION_WINDOW_MS,
  MAX_ROTATE_ATTEMPTS,
  BURNED_TTL_MS,
  BURNED_IP_CAP,
  MAX_PACED_RETRY_MS,
  LIMIT_RE,
  ROTATION_PACING,
  HEAL_REASONS,
  DEFAULT_HELPERS,
  defaultState,
  ipBucket,
  sameExit,
  pruneBurnedIps,
  markBurnedIps,
  isBurnedIp,
  rotationPacing,
  formatWait,
  plainText,
  defaultRoot,
  resolvePluginRoot,
  resolveCliRoot,
  createCore,
} from "./core.js";

export default {
  id: "tunnelr",
  async setup(ctx) {
    // Data root: a shared global folder when the plugin lives in the global
    // OpenCode plugins dir (~/.config/opencode/plugins/); otherwise the current
    // project's .opencode folder. This makes WARP/Tor setup + state shared
    // across every project once installed globally.
    const here = path.dirname(fileURLToPath(import.meta.url));
    const root = resolvePluginRoot(here, ctx.location.directory);
    const log = (...a) => console.error("[tunnelr]", ...a);
    const core = await createCore({ root, log });
    const { netDir, loadState, saveState, rotate, helperAlive, runCommand } = core;

    // ---- command ----------------------------------------------------------
    const tunnelrHandler = async ({ sessionID, prompt }) => {
      const result = await runCommand(prompt.text || "", { label: "/tunnelr" });
      await ctx.session.synthetic({ sessionID, text: result.text });
    };

    await ctx.command.transform((editor) => {
      const desc = "Tunnelr — global egress layer for OpenCode (status/data/rotate/setup/on/off/reset)";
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
