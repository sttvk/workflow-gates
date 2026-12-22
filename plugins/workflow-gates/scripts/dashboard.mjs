// A read-only dashboard: what the agents are doing and where each feature is in the workflow.
//
//   node <plugin>/scripts/dashboard.mjs [project-folder] [--port 4317] [--open] [--transcripts <dir>]
//   node <plugin>/scripts/dashboard.mjs [project-folder] --stop
//
// --transcripts: where Claude Code keeps its session transcripts (default ~/.claude/projects).
// --stop:        stop the project's background dashboard.
// --service:     how the session-start hook starts it in the background (dashboard.autoStart):
//                takes the next free port if --port is busy and records where it runs.
//
// The session-start hook starts it; the owner can also run it in their own terminal (agents are
// blocked from running the plugin's other scripts). It serves one page on 127.0.0.1 only, and
// changes nothing: no approvals, merges or edits. Approving stays a message the owner types in
// Claude Code, which is what keeps it trustworthy. Its one action is its own Stop button
// (POST /api/stop), which only the dashboard's own page can send (see stopAllowed).
//
// Data comes from the records the gates write in the project's .git folder (receipts, approvals,
// the event log) and from Claude Code's own transcripts in ~/.claude/projects.
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { PLUGIN_ROOT } from "../hooks/lib.mjs";
import { buildState, readEvents, listAgents, listBoard, listPlans, listSessions, sessionDetail, readReport } from "./lib/dashboard-data.mjs";
import { specReviewPaused } from "../hooks/approvals.mjs";
import { clearState, running, stopDashboard, whoami, writeState } from "./lib/dashboard-service.mjs";
import { die, openProject } from "./lib/project.mjs";
import { buildUsage } from "./lib/usage.mjs";

const args = process.argv.slice(2);
const opt = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const folder = args.find((a, i) => !a.startsWith("--") && !(i > 0 && ["--port", "--transcripts"].includes(args[i - 1]))) ?? process.cwd();
const transcripts = opt("--transcripts") ? { projectsDir: path.resolve(opt("--transcripts")) } : {};
const { root, cfg: firstCfg } = openProject(folder);
const port = Number(opt("--port") ?? firstCfg.dashboard.port);
if (!Number.isInteger(port) || port < 0 || port > 65535) die("--port takes a number from 0 to 65535.");
const service = args.includes("--service");

if (args.includes("--stop")) {
  console.log(await stopDashboard(firstCfg));
  process.exit(0);
}
// Already running in the background: show it instead of starting a second one.
const existing = service ? null : await running(firstCfg);
if (existing && !opt("--port") && !opt("--transcripts")) {
  console.log(`workflow-gates dashboard for ${firstCfg.projectName} is already running: ${existing.url}`);
  console.log(`Stop it with: node "${process.argv[1]}" "${firstCfg.main}" --stop`);
  if (args.includes("--open")) openBrowser(existing.url);
  process.exit(0);
}

function openBrowser(url) {
  const [cmd, ...pre] = process.platform === "darwin" ? ["open"] : process.platform === "win32" ? ["cmd", "/c", "start", ""] : ["xdg-open"];
  spawn(cmd, [...pre, url], { stdio: "ignore", detached: true }).unref();
}

/** The config as it is now (the owner may change it while the dashboard runs). */
function config() {
  try {
    return openProject(root).cfg;
  } catch {
    return firstCfg;
  }
}

const STATIC = {
  "/": ["index.html", "text/html; charset=utf-8"],
  "/app.js": ["app.js", "text/javascript; charset=utf-8"],
  "/style.css": ["style.css", "text/css; charset=utf-8"],
};

function send(res, status, body, type = "application/json; charset=utf-8") {
  res.writeHead(status, {
    "content-type": type,
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "content-security-policy": "default-src 'self'; style-src 'self'; script-src 'self'; img-src 'self' data:; frame-ancestors 'none'",
  });
  res.end(typeof body === "string" ? body : JSON.stringify(body));
}

/**
 * The Stop button's request comes from this dashboard's own page: its Origin is exactly this
 * server's address, and it carries a custom header. Another website can't send that header
 * without a CORS preflight, which this server never approves, so it can't stop the dashboard.
 */
const stopAllowed = (req) =>
  req.headers.origin === `http://${req.headers.host}` && req.headers["x-workflow-gates"] === "stop";

function shutdown() {
  if (service) clearState(firstCfg, process.pid);
  server.close();
  process.exit(0);
}

const server = http.createServer((req, res) => {
  // Only this machine, by name: a web page elsewhere can't reach in through a rebound DNS name.
  const host = (req.headers.host ?? "").replace(/:\d+$/, "");
  if (!["127.0.0.1", "localhost", "[::1]"].includes(host)) return send(res, 403, { error: "local only" });

  const url = new URL(req.url, "http://127.0.0.1");
  if (req.method === "POST" && url.pathname === "/api/stop") {
    if (!stopAllowed(req)) return send(res, 403, { error: "only the dashboard's own Stop button can stop it" });
    console.log("Stopped from the dashboard page.");
    send(res, 200, { stopped: true });
    return res.on("finish", () => setTimeout(shutdown, 50));
  }
  if (req.method !== "GET") return send(res, 405, { error: "read-only" });

  try {
    if (STATIC[url.pathname]) {
      const [file, type] = STATIC[url.pathname];
      return send(res, 200, readFileSync(path.join(PLUGIN_ROOT, "dashboard", file), "utf8"), type);
    }
    if (url.pathname === "/api/whoami") return send(res, 200, whoami(firstCfg));
    const cfg = config();
    const days = Math.min(Math.max(Number(url.searchParams.get("days")) || 2, 1), 30);
    switch (url.pathname) {
      case "/api/agents": return send(res, 200, listAgents(root, { cfg, ...transcripts }));
      case "/api/board": return send(res, 200, listBoard(root, cfg, { ...transcripts, tasksCacheMs: 5000, paused: (feature) => specReviewPaused(root, feature, cfg) }));
      case "/api/plans": return send(res, 200, listPlans(root, cfg, { paused: (feature) => specReviewPaused(root, feature, cfg) }));
      case "/api/state": return send(res, 200, buildState(root, cfg));
      case "/api/events": return send(res, 200, readEvents(root, cfg, { days }));
      case "/api/usage": {
        // Token use is its own request: summing many transcripts is heavier than the rest.
        const period = Math.min(Math.max(Number(url.searchParams.get("days")) || 7, 1), 90);
        return send(res, 200, buildUsage(root, cfg, { days: period, features: buildState(root, cfg).features.map((f) => f.feature), ...transcripts }));
      }
      case "/api/sessions": return send(res, 200, listSessions(root, { days, cfg, ...transcripts }));
      case "/api/session": {
        const detail = sessionDetail(root, url.searchParams.get("id") ?? "", url.searchParams.get("agent"), transcripts);
        return detail ? send(res, 200, detail) : send(res, 404, { error: "no such session in this project" });
      }
      case "/api/report": {
        const text = readReport(root, cfg, url.searchParams.get("dir") ?? "", url.searchParams.get("file") ?? "");
        return text === null ? send(res, 404, { error: "no such report" }) : send(res, 200, { text });
      }
      default: return send(res, 404, { error: "not found" });
    }
  } catch (err) {
    return send(res, 500, { error: err.message });
  }
});

// In the background, a busy port moves on to the next one (another project's dashboard, say).
let tries = 0;
server.on("error", (err) => {
  if (service && err.code === "EADDRINUSE" && port !== 0 && ++tries <= 20) return server.listen(port + tries, "127.0.0.1");
  die(`the dashboard can't listen on port ${port + tries}: ${err.message}`);
});
server.on("listening", () => {
  const url = `http://127.0.0.1:${server.address().port}/`;
  console.log(`workflow-gates dashboard for ${firstCfg.projectName}: ${url}`);
  if (service) {
    writeState(firstCfg, { pid: process.pid, port: server.address().port, url, pluginRoot: PLUGIN_ROOT, startedAt: new Date().toISOString() });
    process.on("SIGTERM", shutdown);
    process.on("SIGINT", shutdown);
    process.on("SIGHUP", () => {}); // keep running when the terminal or session that started it closes
  } else {
    console.log("Read-only. Ctrl+C to stop.");
  }
  if (args.includes("--open")) openBrowser(url);
});
server.listen(port, "127.0.0.1");
