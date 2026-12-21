// Workflow gates dashboard: which agents are running, the tokens each has used, and a one-line
// brief of what each is doing. It polls the local server and draws what it gets. Everything from
// the server goes into the page as text (textContent), never as HTML: transcripts are arbitrary text.

const POLL_MS = 3000;
const DONE_LIMIT = 12;
const $ = (sel) => document.querySelector(sel);
let lastOk = 0;
let stopped = false;

/** 1234 -> "1.2k", 5_600_000 -> "5.6M". */
const tokens = (n) => (n == null ? "" : n >= 1e7 ? `${Math.round(n / 1e6)}M` : n >= 1e6 ? `${(n / 1e6).toFixed(1)}M`
  : n >= 1e4 ? `${Math.round(n / 1e3)}k` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}k` : String(n));
const shortModel = (m) => (m ?? "").replace(/^claude-/, "").replace(/-(\d+)-(\d+)$/, " $1.$2");

function h(tag, attrs = {}, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === null || v === undefined || v === false) continue;
    if (k === "text") el.textContent = v;
    else el.setAttribute(k, v === true ? "" : v);
  }
  for (const kid of kids.flat()) if (kid) el.append(kid);
  return el;
}

function ago(iso) {
  if (!iso) return "";
  const sec = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
  if (sec < 10) return "just now";
  if (sec < 60) return `${Math.round(sec)} s ago`;
  if (sec < 3600) return `${Math.round(sec / 60)} min ago`;
  return `${Math.round(sec / 3600)} h ago`;
}

/** One agent: lamp, name and model, tokens; its brief; its latest step. */
function row(a, { child = false } = {}) {
  return h("article", { class: `agent${child ? " child" : ""}`, "data-active": String(a.active) },
    h("div", { class: "agent-head" },
      h("span", { class: "lamp", "data-state": a.active ? "on" : "off", "aria-hidden": "true" }),
      h("h3", { text: a.name }),
      a.model ? h("span", { class: "model", text: shortModel(a.model) }) : null,
      h("span", { class: "tokens", text: `${tokens(a.tokens)} tokens` })),
    h("p", { class: "brief", text: a.brief }),
    a.now ? h("p", { class: `now${a.now.error ? " error" : ""}` },
      h("span", { class: "mono", text: a.now.text }), ` · ${a.active ? ago(a.now.at) : `finished ${ago(a.updated)}`}`) : null);
}

function render({ sessions }) {
  const running = sessions.filter((s) => s.active);
  const runningCount = running.reduce((n, s) => n + 1 + s.agents.filter((a) => a.active).length, 0);
  const runningTokens = running.reduce((n, s) => n + s.tokens + s.agents.filter((a) => a.active).reduce((m, a) => m + a.tokens, 0), 0);
  $("#summary").textContent = runningCount
    ? `${runningCount} running · ${tokens(runningTokens)} tokens so far`
    : "Nothing running right now";

  $("#running").replaceChildren(...(running.length
    ? running.map((s) => h("div", { class: "group" }, row(s), ...s.agents.filter((a) => a.active).map((a) => row(a, { child: true }))))
    : [h("p", { class: "empty", text: "No agents are running. Start something in Claude Code and it appears here." })]));

  // Finished: idle sessions, and the finished subagents of every session, newest first.
  const done = [
    ...sessions.filter((s) => !s.active),
    ...sessions.flatMap((s) => s.agents.filter((a) => !a.active)),
  ].sort((a, b) => String(b.updated).localeCompare(String(a.updated))).slice(0, DONE_LIMIT);
  $("#done").replaceChildren(...(done.length ? done.map((a) => row(a)) : [h("p", { class: "empty", text: "Nothing yet today." })]));
}

async function refresh() {
  try {
    const r = await fetch("/api/agents", { cache: "no-store" });
    const body = await r.json();
    if (!r.ok) throw new Error(body.error ?? r.statusText);
    render(body);
    lastOk = Date.now();
    tickLive();
  } catch (err) {
    const live = $("#live");
    live.dataset.state = "error";
    live.textContent = `Can't reach the dashboard (${err.message}). Is it still running?`;
  }
}

function tickLive() {
  if (!lastOk || stopped) return;
  const live = $("#live");
  live.dataset.state = "ok";
  live.textContent = `Live, updated ${ago(new Date(lastOk).toISOString())}`;
}

async function loadProject() {
  try {
    const me = await (await fetch("/api/whoami", { cache: "no-store" })).json();
    const name = String(me.root ?? "").split(/[\\/]/).filter(Boolean).pop();
    if (name) {
      $("#project").textContent = name;
      document.title = `${name}: agents`;
    }
  } catch {
    // keep the default title
  }
}

$("#stop").addEventListener("click", async () => {
  if (!window.confirm("Stop the dashboard? It starts again with your next Claude Code session in this project.")) return;
  const button = $("#stop");
  button.disabled = true;
  try {
    const r = await fetch("/api/stop", { method: "POST", headers: { "x-workflow-gates": "stop" } });
    if (!r.ok) throw new Error((await r.json()).error ?? r.statusText);
    stopped = true;
    const live = $("#live");
    live.dataset.state = "stopped";
    live.textContent = "Dashboard stopped. It starts again with your next Claude Code session; you can close this tab.";
    button.hidden = true;
  } catch (err) {
    button.disabled = false;
    window.alert(`Couldn't stop the dashboard: ${err.message}`);
  }
});

document.addEventListener("visibilitychange", () => { if (!document.hidden && !stopped) refresh(); });
setInterval(() => { if (!document.hidden && !stopped) refresh(); }, POLL_MS);
setInterval(tickLive, 1000);
loadProject();
refresh();
