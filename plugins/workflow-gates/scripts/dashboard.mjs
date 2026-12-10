// A read-only dashboard: what the agents are doing and where each feature is in the workflow.
//
//   node <plugin>/scripts/dashboard.mjs [project-folder] [--port 4317] [--open] [--transcripts <dir>]
//
// --transcripts: where Claude Code keeps its session transcripts (default ~/.claude/projects).
//
// Run it in your own terminal (agents are blocked from running the plugin's other scripts). It
// serves one page on 127.0.0.1 only, and changes nothing: no approvals, merges or edits. Approving
// stays a message the owner types in Claude Code, which is what keeps it trustworthy.
//
// Data comes from the records the gates write in the project's .git folder (receipts, approvals,
// the event log) and from Claude Code's own transcripts in ~/.claude/projects.
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import http from "node:http";
import path from "node:path";
import { PLUGIN_ROOT } from "../hooks/lib.mjs";
import { buildState, readEvents, listSessions, sessionDetail, readReport } from "./lib/dashboard-data.mjs";
import { die, openProject } from "./lib/project.mjs";
import { buildUsage } from "./lib/usage.mjs";

const args = process.argv.slice(2);
const opt = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const folder = args.find((a, i) => !a.startsWith("--") && !(i > 0 && ["--port", "--transcripts"].includes(args[i - 1]))) ?? process.cwd();
const transcripts = opt("--transcripts") ? { projectsDir: path.resolve(opt("--transcripts")) } : {};
const port = Number(opt("--port") ?? 4317);
if (!Number.isInteger(port) || port < 0 || port > 65535) die("--port takes a number from 0 to 65535.");
const { root, cfg: firstCfg } = openProject(folder);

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

const server = http.createServer((req, res) => {
  // Only this machine, by name: a web page elsewhere can't reach in through a rebound DNS name.
  const host = (req.headers.host ?? "").replace(/:\d+$/, "");
  if (!["127.0.0.1", "localhost", "[::1]"].includes(host)) return send(res, 403, { error: "local only" });
  if (req.method !== "GET") return send(res, 405, { error: "read-only" });

  const url = new URL(req.url, "http://127.0.0.1");
  try {
    if (STATIC[url.pathname]) {
      const [file, type] = STATIC[url.pathname];
      return send(res, 200, readFileSync(path.join(PLUGIN_ROOT, "dashboard", file), "utf8"), type);
    }
    const cfg = config();
    const days = Math.min(Math.max(Number(url.searchParams.get("days")) || 2, 1), 30);
    switch (url.pathname) {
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

server.listen(port, "127.0.0.1", () => {
  const url = `http://127.0.0.1:${server.address().port}/`;
  console.log(`workflow-gates dashboard for ${firstCfg.projectName}: ${url}`);
  console.log("Read-only. Ctrl+C to stop.");
  if (args.includes("--open")) {
    const [cmd, ...pre] = process.platform === "darwin" ? ["open"] : process.platform === "win32" ? ["cmd", "/c", "start", ""] : ["xdg-open"];
    spawn(cmd, [...pre, url], { stdio: "ignore", detached: true }).unref();
  }
});
