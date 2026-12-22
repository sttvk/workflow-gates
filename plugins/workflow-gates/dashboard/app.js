// Workflow gates dashboard. Three tabs: Agents (a board of every task by where it stands, with the
// agents that worked on each: tokens and a one-line brief of what each did), Plans (each feature's spec
// and where it stands) and Tickets.
// It polls the local server and draws what it gets. Everything from the server goes into the page as
// text nodes, never as HTML: transcripts, specs and tickets are text agents wrote.

const POLL_MS = 3000;
const PLANS_MS = 10_000; // specs and tickets change slowly, and reading them costs more
const TABS = ["agents", "plans", "tickets"];
let tab = TABS.includes(location.hash.slice(1)) ? location.hash.slice(1) : "agents";
let plansJson = ""; // the last plans answer drawn, so an unchanged one isn't drawn again
let plansAt = 0;
const open = new Set(); // which <details> the owner opened, kept across redraws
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
  if (sec < 48 * 3600) return `${Math.round(sec / 3600)} h ago`;
  return `${Math.round(sec / 86400)} days ago`;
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

// ---------- a small, safe Markdown view ----------
// Enough for specs and tickets: headings, lists, tables, code blocks, **bold** and `code`.
// Built from elements and text nodes only, so nothing in a file can become HTML or script.

function inline(text) {
  return text.split(/(\*\*[^*]+\*\*|`[^`]+`)/).filter(Boolean).map((part) =>
    part.startsWith("**") && part.endsWith("**") && part.length > 4 ? h("strong", { text: part.slice(2, -2) })
      : part.startsWith("`") && part.endsWith("`") && part.length > 2 ? h("code", { text: part.slice(1, -1) })
        : document.createTextNode(part));
}

function markdown(text) {
  const out = [];
  const lines = String(text ?? "").replace(/\r\n/g, "\n").split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (/^\s*```/.test(line)) {
      const code = [];
      while (++i < lines.length && !/^\s*```/.test(lines[i])) code.push(lines[i]);
      out.push(h("pre", { text: code.join("\n") }));
    } else if (/^#{1,6}\s/.test(line)) {
      const level = Math.min(line.match(/^#+/)[0].length + 2, 6);
      out.push(h(`h${level}`, {}, inline(line.replace(/^#+\s+/, ""))));
    } else if (/^\s*\|/.test(line)) {
      const rows = [];
      for (; i < lines.length && /^\s*\|/.test(lines[i]); i++) {
        if (!/^\s*\|?[\s:|-]+$/.test(lines[i])) rows.push(lines[i].trim().replace(/^\||\|$/g, "").split("|").map((c) => c.trim()));
      }
      i--;
      if (!rows.length) continue;
      const [head, ...body] = rows;
      out.push(h("div", { class: "table-wrap" }, h("table", {},
        h("thead", {}, h("tr", {}, ...head.map((c) => h("th", {}, inline(c))))),
        h("tbody", {}, ...body.map((r) => h("tr", {}, ...r.map((c) => h("td", {}, inline(c)))))))));
    } else if (/^\s*([-*+]|\d+\.)\s/.test(line)) {
      const ordered = /^\s*\d+\./.test(line);
      const items = [];
      for (; i < lines.length && /^\s*([-*+]|\d+\.)\s/.test(lines[i]); i++) items.push(h("li", {}, inline(lines[i].replace(/^\s*([-*+]|\d+\.)\s+/, ""))));
      i--;
      out.push(h(ordered ? "ol" : "ul", {}, ...items));
    } else if (line.trim()) {
      const para = [line];
      while (i + 1 < lines.length && lines[i + 1].trim() && !/^(\s*```|#{1,6}\s|\s*\||\s*([-*+]|\d+\.)\s)/.test(lines[i + 1])) para.push(lines[++i]);
      out.push(h("p", {}, inline(para.join(" "))));
    }
  }
  return h("div", { class: "doc" }, ...out);
}

/** A section the owner can open and close; stays open across redraws. */
function fold(key, summary, body) {
  const d = h("details", { class: "fold", open: open.has(key) }, h("summary", {}, ...[summary].flat()), body);
  d.addEventListener("toggle", () => (d.open ? open.add(key) : open.delete(key)));
  return d;
}

const pill = (status) => h("span", { class: "pill", "data-state": status.state, text: status.text });

function renderPlans({ features }) {
  $("#plans").replaceChildren(...(features.length ? features.map((f) => h("article", { class: "plan" },
    h("div", { class: "plan-head" },
      h("h3", { text: f.feature }),
      f.lane === "small" ? h("span", { class: "model", text: "small change" }) : null,
      pill(f.spec.status)),
    h("p", { class: "now" }, h("span", { class: "mono", text: f.spec.path }),
      f.spec.version ? ` · ${f.spec.source === "reviewed" ? "reviewed" : "committed"} version ${f.spec.version}` : ""),
    f.spec.draft ? h("p", { class: "now", text: f.spec.text
      ? `Draft in progress: the planner has a newer version that hasn't been reviewed yet. This is the last ${f.spec.source} version.`
      : "Draft in progress: nothing reviewed or committed yet. It appears here once its review runs." }) : null,
    f.spec.brief ? fold(`${f.feature}:brief`, "The reviewer's brief for you", markdown(f.spec.brief)) : null,
    f.spec.ownerDecisions ? fold(`${f.feature}:decisions`, "Your decisions recorded in the spec", markdown(f.spec.ownerDecisions)) : null,
    f.spec.text ? fold(`${f.feature}:spec`, `The full ${f.lane === "small" ? "note" : "spec"} (${f.spec.text.split("\n").length} lines)`, markdown(f.spec.text))
      : f.spec.draft ? null : h("p", { class: "empty", text: "No spec written yet." }))) : [h("p", { class: "empty", text: "No features yet. Ask Claude for one and its spec appears here." })]));

  const withTickets = features.filter((f) => f.tickets.length);
  $("#tickets").replaceChildren(...(withTickets.length ? withTickets.map((f) => {
    const done = f.tickets.filter((t) => t.status.text === "On main").length;
    return h("section", { class: "ticket-group" },
      h("div", { class: "plan-head" },
        h("h3", { text: f.feature }),
        h("span", { class: "tokens", text: `${done} of ${f.tickets.length} on main` })),
      f.ticketsReview?.state === "failed" ? h("p", { class: "now error", text: `Tickets review found problems (${f.ticketsReview.detail}); the planner is fixing them.` }) : null,
      ...f.tickets.map((t) => fold(`${f.feature}:${t.nn}`, [h("span", { class: "ticket-title" }, inline(t.title)), pill(t.status)],
        h("div", {}, h("p", { class: "now" }, h("span", { class: "mono", text: t.path }), ` · branch ${t.branch}`), markdown(t.text)))));
  }) : [h("p", { class: "empty", text: "No tickets yet. They appear once a spec is approved and the planner splits it." })]));
}

async function refreshPlans(force = false) {
  if (!force && Date.now() - plansAt < PLANS_MS) return;
  plansAt = Date.now();
  try {
    const r = await fetch("/api/plans", { cache: "no-store" });
    const text = await r.text();
    if (!r.ok) throw new Error(JSON.parse(text).error ?? r.statusText);
    if (text !== plansJson) {
      plansJson = text;
      renderPlans(JSON.parse(text));
    }
  } catch (err) {
    const where = tab === "tickets" ? "#tickets" : "#plans";
    $(where).replaceChildren(h("p", { class: "empty", text: `Couldn't load the plans (${err.message}).` }));
  }
}

// ---------- tabs ----------

function showTab(name, { focus = false } = {}) {
  tab = name;
  for (const t of TABS) {
    const button = $(`#tab-${t}`);
    button.setAttribute("aria-selected", String(t === name));
    button.tabIndex = t === name ? 0 : -1;
    $(`#view-${t}`).hidden = t !== name;
  }
  if (focus) $(`#tab-${name}`).focus();
  if (location.hash.slice(1) !== name) history.replaceState(null, "", `#${name}`);
  if (name !== "agents") refreshPlans(true);
}

for (const t of TABS) $(`#tab-${t}`).addEventListener("click", () => showTab(t));
$(".tabs").addEventListener("keydown", (e) => {
  const step = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
  if (!step) return;
  e.preventDefault();
  showTab(TABS[(TABS.indexOf(tab) + step + TABS.length) % TABS.length], { focus: true });
});
window.addEventListener("hashchange", () => { const t = location.hash.slice(1); if (TABS.includes(t) && t !== tab) showTab(t); });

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

// ---------- the board ----------

const ROLE = { reviewer: "reviewer", session: "session" };

/** One agent on a card: lamp, name, model, tokens; what it did; while running, its latest step. */
function who(a, { brief = true } = {}) {
  return h("div", { class: "who", "data-active": String(a.active) },
    h("div", { class: "who-head" },
      h("span", { class: "lamp", "data-state": a.active ? "on" : "off", "aria-hidden": "true" }),
      h("strong", { text: a.name }),
      a.model ? h("span", { class: "model", text: shortModel(a.model) }) : null,
      h("span", { class: "tokens", text: tokens(a.tokens) })),
    brief && (a.role !== ROLE.reviewer || !a.active) ? h("p", { text: a.brief }) : null,
    a.active && a.now ? h("p", { class: `now${a.now.error ? " error" : ""}` }, h("span", { class: "mono", text: a.now.text }), ` · ${ago(a.now.at)}`)
      : h("p", { class: "now", text: a.active ? "starting" : `finished ${ago(a.updated)}` }));
}

/** "7 planner, 4 operator, spec reviewer" for a folded list of finished agents. */
function tally(agents) {
  const n = new Map();
  for (const a of agents) n.set(a.name, (n.get(a.name) ?? 0) + 1);
  return [...n].map(([name, k]) => (k > 1 ? `${k} ${name}` : name)).join(", ");
}

const SHOW_FINISHED = 3; // more finished agents than this fold into one line

function card(c, col) {
  const running = c.agents.filter((a) => a.active);
  const finished = c.agents.filter((a) => !a.active);
  const where = c.kind === "agent" ? (c.agents[0]?.from ? `for the ${c.agents[0].from.toLowerCase()}` : "not on a task")
    : c.kind === "plan" ? c.feature : `${c.feature}${c.nn && !c.title.startsWith(c.nn) ? ` · ${c.nn}` : ""}`;
  return h("article", { class: "card", "data-col": col, "data-active": String(c.active) },
    h("p", { class: "card-where", text: where }),
    h("h3", {}, inline(c.kind === "agent" ? c.agents[0]?.name === "Main session" ? `Main session: ${c.title}` : c.title : c.title)),
    c.kind === "agent" ? null : pill(c.status),
    c.agents.length && c.kind !== "agent" ? h("p", { class: "card-foot" },
      h("span", { class: "tokens", text: `${tokens(c.tokens)} tokens` }),
      h("span", { text: `${c.agents.length} agent${c.agents.length === 1 ? "" : "s"}${running.length ? `, ${running.length} running` : ""}` })) : null,
    c.kind === "agent" ? who(c.agents[0], { brief: false }) : [
      ...running.map(who),
      ...(finished.length <= SHOW_FINISHED ? finished.map(who)
        : [fold(`card:${c.id}`, `Done earlier: ${tally(finished)}`, h("div", {}, ...finished.map(who)))]),
    ]);
}

function renderBoard({ columns }) {
  $("#kanban").replaceChildren(...columns.map((col) => h("section", { class: "column", "data-col": col.id, "aria-label": col.title },
    h("h2", {}, col.title, h("span", { class: "count", text: String(col.cards.length) })),
    ...(col.cards.length ? col.cards.map((c) => card(c, col.id)) : [h("p", { class: "empty small", text: "Nothing here." })]))));
}

async function refresh() {
  try {
    const r = await fetch("/api/board", { cache: "no-store" });
    const body = await r.json();
    if (!r.ok) throw new Error(body.error ?? r.statusText);
    renderBoard(body);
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

const tick = () => {
  if (document.hidden || stopped) return;
  refresh();
  if (tab !== "agents") refreshPlans();
};
document.addEventListener("visibilitychange", tick);
setInterval(tick, POLL_MS);
setInterval(tickLive, 1000);
loadProject();
showTab(tab);
refresh();
