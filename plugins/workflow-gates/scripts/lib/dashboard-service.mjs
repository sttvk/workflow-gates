// The dashboard as a background service: one per project, started by the session-start hook
// (dashboard.autoStart), reused while it runs, stopped with `dashboard.mjs --stop`.
//
// Its address and process id are kept in .git/<recordsPrefix>-state/dashboard.json, which agents
// can't write. Before reusing or stopping a dashboard, we ask it who it is (/api/whoami), so a
// stale record or a process id reused by another program is never trusted or killed.
import { spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { realPath, recordsDir, PLUGIN_ROOT, SCRIPTS_DIR } from "../../hooks/lib.mjs";

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const APP = "workflow-gates-dashboard";

export const stateFile = (cfg) => path.join(recordsDir(cfg.main, cfg, "state"), "dashboard.json");
export const stopCommand = (cfg) => `node "${path.join(SCRIPTS_DIR, "dashboard.mjs")}" "${cfg.main}" --stop`;

export function readState(cfg) {
  try {
    return JSON.parse(readFileSync(stateFile(cfg), "utf8"));
  } catch {
    return null;
  }
}

/** Written by the dashboard itself once it is listening. */
export function writeState(cfg, state) {
  mkdirSync(path.dirname(stateFile(cfg)), { recursive: true });
  writeFileSync(stateFile(cfg), JSON.stringify(state, null, 2));
}

/** Remove the record, but only if it still describes process `pid` (a newer dashboard may own it). */
export function clearState(cfg, pid) {
  const state = readState(cfg);
  if (state && (pid == null || state.pid === pid)) rmSync(stateFile(cfg), { force: true });
}

/** What the dashboard answers at /api/whoami. */
export const whoami = (cfg) => ({ app: APP, root: realPath(cfg.main), pluginRoot: PLUGIN_ROOT, pid: process.pid });

/** The /api/whoami answer of the server at `port`, or null if nothing (or something else) answers. */
export function probe(port, timeout = 1000) {
  return new Promise((resolve) => {
    const req = http.get({ host: "127.0.0.1", port, path: "/api/whoami", timeout }, (res) => {
      let body = "";
      res.on("data", (d) => (body += d)).on("end", () => {
        try {
          const info = JSON.parse(body);
          resolve(info?.app === APP ? info : null);
        } catch {
          resolve(null);
        }
      });
    });
    req.on("timeout", () => req.destroy());
    req.on("error", () => resolve(null));
  });
}

/** The running dashboard of this project, checked by asking it, or null. Clears a stale record. */
export async function running(cfg) {
  const state = readState(cfg);
  if (!state?.port) return null;
  const info = await probe(state.port);
  if (info && info.root === realPath(cfg.main) && info.pid === state.pid) return { ...state, pluginRoot: info.pluginRoot };
  clearState(cfg, state.pid);
  return null;
}

/**
 * Make sure this project's dashboard runs; start it in the background if not.
 * A dashboard from another copy or version of the plugin is replaced.
 * @returns { url, started } or null when dashboard.autoStart is off
 */
export async function ensureDashboard(cfg, { waitMs = 5000 } = {}) {
  if (!cfg.dashboard.autoStart) return null;
  const current = await running(cfg);
  if (current && current.pluginRoot === PLUGIN_ROOT) return { url: current.url, started: false };
  if (current) await stopDashboard(cfg);

  const log = path.join(path.dirname(stateFile(cfg)), "dashboard.log");
  mkdirSync(path.dirname(log), { recursive: true });
  const fd = openSync(log, "w"); // a fresh log per start
  const child = spawn(process.execPath, [path.join(SCRIPTS_DIR, "dashboard.mjs"), cfg.main, "--service", "--port", String(cfg.dashboard.port)], {
    cwd: cfg.main, detached: true, stdio: ["ignore", fd, fd], windowsHide: true,
  });
  child.unref();
  closeSync(fd);

  for (const until = Date.now() + waitMs; Date.now() < until;) {
    await sleep(100);
    const now = await running(cfg);
    if (now?.pid === child.pid) return { url: now.url, started: true };
    if (child.exitCode != null) break;
  }
  const tail = existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").slice(-3).join(" ") : "";
  throw new Error(`the dashboard didn't start${tail ? ` (${tail})` : ""}`);
}

/** Stop this project's dashboard. @returns what happened, in one line */
export async function stopDashboard(cfg) {
  const current = await running(cfg);
  if (!current) return "No dashboard is running for this project.";
  try {
    process.kill(current.pid, "SIGTERM");
  } catch (err) {
    if (err.code !== "ESRCH") throw err;
  }
  for (let i = 0; i < 30 && (await probe(current.port, 300)); i++) await sleep(100);
  clearState(cfg, current.pid);
  return `Stopped the dashboard at ${current.url}.`;
}
