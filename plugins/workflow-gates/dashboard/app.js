// Workflow gates dashboard. Read-only: it polls the local server and draws what it gets.
// Everything from the server goes into the page as text (textContent), never as HTML:
// transcripts and commands are arbitrary text.

const POLL_MS = 3000;
const SVG = "http://www.w3.org/2000/svg";
const $ = (sel) => document.querySelector(sel);

const view = { state: null, events: [], sessions: [], filter: "all", drawer: null, lastOk: 0, usage: null, usageDays: 7, usageAt: 0 };
const USAGE_MS = 30_000; // token totals read many transcripts: refresh them less often

/** 1234 -> "1.2k", 5_600_000 -> "5.6M". */
const tokens = (n) => (n == null ? "" : n >= 1e7 ? `${Math.round(n / 1e6)}M` : n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e4 ? `${Math.round(n / 1e3)}k` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}k` : String(n));

// ---------- tiny DOM helpers ----------

function build(ns, tag, attrs = {}, kids = []) {
  const el = ns ? document.createElementNS(ns, tag) : document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v === null || v === undefined || v === false) continue;
    if (k === "text") el.textContent = v;
    else if (k === "on") for (const [ev, fn] of Object.entries(v)) el.addEventListener(ev, fn);
    else el.setAttribute(k, v === true ? "" : v);
  }
  for (const kid of [kids].flat(Infinity)) if (kid !== null && kid !== undefined && kid !== false) el.append(kid);
  return el;
}
const h = (tag, attrs, ...kids) => build(null, tag, attrs, kids);
const s = (tag, attrs, ...kids) => build(SVG, tag, attrs, kids);

function ago(iso) {
  if (!iso) return "";
  const sec = Math.max(0, (Date.now() - new Date(iso).getTime()) / 1000);
  if (sec < 10) return "just now";
  if (sec < 60) return `${Math.round(sec)} s ago`;
  if (sec < 3600) return `${Math.round(sec / 60)} min ago`;
  if (sec < 86400) return `${Math.round(sec / 3600)} h ago`;
  return new Date(iso).toLocaleDateString(undefined, { month: "short", day: "numeric" });
}
const clock = (iso) => (iso ? new Date(iso).toLocaleTimeString(undefined, { hour: "2-digit", minute: "2-digit", second: "2-digit" }) : "");
const time = (iso, text = ago(iso)) => h("time", { datetime: iso, title: iso ? new Date(iso).toLocaleString() : null, text });
const shortModel = (m) => (m ?? "").replace(/^claude-/, "").replace(/-(\d+)-(\d+)$/, " $1.$2");
const lamp = (state) => h("span", { class: "lamp", "data-state": state });
const clip = (t, n) => (t && t.length > n ? `${t.slice(0, n)}…` : t ?? "");

async function get(url) {
  const r = await fetch(url, { cache: "no-store" });
  const body = await r.json();
  if (!r.ok) throw new Error(body.error ?? r.statusText);
  return body;
}

// ---------- polling ----------

async function refresh() {
  try {
    const [state, events, sessions] = await Promise.all([get("/api/state"), get("/api/events"), get("/api/sessions")]);
    Object.assign(view, { state, events, sessions, lastOk: Date.now() });
    render();
    if (view.drawer?.refresh) await view.drawer.refresh();
    if (Date.now() - view.usageAt > USAGE_MS) await loadUsage();
  } catch (err) {
    const live = $("#live");
    live.dataset.state = "error";
    live.textContent = `Can't reach the dashboard server (${err.message}). Is it still running?`;
  }
}

async function loadUsage() {
  view.usageAt = Date.now();
  try {
    view.usage = await get(`/api/usage?days=${view.usageDays}`);
  } catch (err) {
    view.usage = { error: err.message };
  }
  renderIfChanged("usage", view.usage, renderUsage);
}

function tickLive() {
  if (!view.lastOk) return;
  const live = $("#live");
  live.dataset.state = "ok";
  live.textContent = `Live, updated ${ago(new Date(view.lastOk).toISOString())}`;
}

// ---------- header and health ----------

function renderTop() {
  const st = view.state;
  document.title = `${st.project}: workflow gates`;
  $("#project").textContent = st.project;
  const c = st.main.commit;
  $("#main-line").replaceChildren(
    `${st.main.branch} is at `, h("code", { text: c?.hash ?? "no commits" }),
    c ? ` "${clip(c.subject, 70)}", ` : "", c ? time(c.at) : "",
    st.plugin.version ? `. Plugin ${st.plugin.version}.` : "",
  );
  const health = $("#health");
  health.hidden = st.health.length === 0;
  health.replaceChildren(...st.health.map((p) => h("p", { text: `The main branch isn't guarded: ${p}` })));
}

// ---------- features: the track diagram ----------

const MAIN_STATIONS = [
  ["spec", "Spec"], ["specReview", "Spec review"], ["approval", "Your approval"], ["tickets", "Tickets"], ["ticketsReview", "Tickets review"],
];
const NOTE_STATIONS = [["spec", "Note"], ["specReview", "Note review"], ["approval", "Your approval"]];
const stationsOf = (f) => (f.lane === "small" ? NOTE_STATIONS : MAIN_STATIONS);
const STATE_WORDS = { done: "passed", active: "in progress", owner: "waiting for you", failed: "failed", todo: "not started" };

/** Build, review and on-main states for one ticket. */
function ticketSteps(t) {
  if (t.merged && !t.exists) {
    const done = { state: "done", detail: "on main (its branch was deleted after merging)" };
    return { build: done, review: done, merged: done };
  }
  const build = t.orphan ? { state: "failed", detail: "this branch has no ticket file, so the plan gate blocks its code" }
    : !t.exists ? { state: "todo", detail: "no branch yet" }
      : t.review ? { state: "done", detail: `${t.ahead} commit(s) on the branch` }
        : { state: "active", detail: t.commit ? `last commit "${t.commit.subject}"` : "branch created" };
  const review = !t.review ? { state: "todo", detail: t.exists ? "not reviewed yet" : "" }
    : t.review.passed ? { state: "done", detail: `passed ${ago(t.review.at)}` }
      : { state: "failed", detail: `${t.review.failed.length} check(s) failed` };
  const merged = t.merged ? { state: "done", detail: "on main" }
    : t.review?.passed ? { state: "active", detail: t.behind ? `ready, but ${t.behind} commit(s) behind main: rebase and review again` : "ready to merge" }
      : { state: "todo", detail: "" };
  return { build, review, merged };
}

/** A reviewer's lamp: passed, failed, advice given, or not run. */
function reviewerState(r) {
  if (/^not run|^skipped/.test(r.detail ?? "")) return "todo";
  return r.ok ? "done" : "failed";
}

function station(x, y, state, label, onOpen) {
  const g = s("g", {
    class: "station", "data-state": state, tabindex: "0", role: "button",
    "aria-label": `${label}: ${STATE_WORDS[state] ?? state}`,
    on: { click: onOpen, keydown: (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); onOpen(); } } },
  },
  s("circle", { class: "focus", cx: x, cy: y, r: 17 }),
  s("circle", { class: "halo", cx: x, cy: y, r: 12 }),
  s("circle", { class: "bulb", cx: x, cy: y, r: 9 }),
  s("title", { text: `${label}: ${STATE_WORDS[state] ?? state}` }));
  return g;
}

function trackSvg(f) {
  const stations = stationsOf(f);
  const xs = stations.map((_, i) => 30 + i * 115);
  const junction = xs.at(-1) + 60, laneStart = junction + 40, cols = [740, 840, 935], end = 985;
  const y0 = 40, gap = 40;
  const lanes = Math.max(f.tickets.length, 1);
  const height = y0 + (lanes - 1) * gap + 34;
  const svg = s("svg", { viewBox: `0 0 1000 ${height}`, role: "group", "aria-label": `${f.feature} workflow` });
  const on = (st) => st === "done";

  // Main line: each segment is lit once the station before it passed.
  stations.forEach(([key], i) => {
    const next = i < xs.length - 1 ? xs[i + 1] : junction;
    svg.append(s("line", { class: `seg ${on(f.steps[key].state) ? "on" : "off"}`, x1: xs[i], y1: y0, x2: next, y2: y0 }));
  });

  // Sidings: one lane per ticket, fanning out after the tickets review and rejoining main.
  if (f.tickets.length) {
    cols.forEach((x, i) => svg.append(s("text", { class: "head", x, y: y0 - 20, "text-anchor": "middle", text: ["Build", "Review", "On main"][i] })));
    svg.append(s("rect", { class: "terminal", x: end - 3, y: y0 - 14, width: 6, height: 28, rx: 2 }));
  }
  f.tickets.forEach((t, i) => {
    const y = y0 + i * gap;
    const st = ticketSteps(t);
    const lit = t.exists || t.merged ? "on" : "off";
    const fan = i === 0 ? `M${junction},${y0} L${laneStart},${y}` : `M${junction},${y0} C${junction + 25},${y0} ${laneStart - 25},${y} ${laneStart},${y}`;
    svg.append(s("path", { class: `seg ${on(f.steps[stations.at(-1)[0]].state) ? lit : "off"}`, d: fan }));
    svg.append(s("line", { class: `seg ${lit}`, x1: laneStart, y1: y, x2: cols[0], y2: y }));
    svg.append(s("line", { class: `seg ${on(st.build.state) ? "on" : "off"}`, x1: cols[0], y1: y, x2: cols[1], y2: y }));
    svg.append(s("line", { class: `seg ${on(st.review.state) ? "on" : "off"}`, x1: cols[1], y1: y, x2: cols[2], y2: y }));
    const back = i === 0 ? `M${cols[2]},${y} L${end},${y0}` : `M${cols[2]},${y} C${cols[2] + 30},${y} ${end - 25},${y0} ${end},${y0}`;
    svg.append(s("path", { class: `seg ${on(st.merged.state) ? "on" : "off"}`, d: back }));
    svg.append(s("text", { class: "ticket", x: laneStart + 6, y: y - 9, text: clip(`${t.nn} ${t.slug}`.trim(), 22) }));
    const name = f.lane === "small" ? "The change" : `Ticket ${t.nn}`;
    svg.append(station(cols[0], y, st.build.state, `${name} build`, () => openTicket(f, t, "build")));
    svg.append(station(cols[1], y, st.review.state, `${name} review`, () => openTicket(f, t, "review")));
    // One small lamp per AI reviewer under the review station (details in the drawer).
    const rv = t.review?.reviewers ?? [];
    rv.forEach((r, k) => svg.append(s("circle", {
      class: "rdot", "data-state": reviewerState(r), cx: cols[1] - ((rv.length - 1) * 9) / 2 + k * 9, cy: y + 18, r: 3.2,
    }, s("title", { text: `${r.name}: ${r.detail}` }))));
    svg.append(station(cols[2], y, st.merged.state, `${name} on main`, () => openTicket(f, t, "merged")));
  });
  if (!f.tickets.length) svg.append(s("text", { x: laneStart, y: y0 + 4, text: "Tickets branch off here once they pass review" }));

  stations.forEach(([key, label], i) => {
    svg.append(station(xs[i], y0, f.steps[key].state, label, () => openStep(f, key, label)));
    // The spec's reviewers, one small lamp each, above the spec review station.
    const rv = key === "specReview" ? f.specReviewers ?? [] : [];
    rv.forEach((r, k) => svg.append(s("circle", {
      class: "rdot", "data-state": reviewerState(r), cx: xs[i] - ((rv.length - 1) * 9) / 2 + k * 9, cy: y0 - 18, r: 3.2,
    }, s("title", { text: `${r.name}: ${r.detail}` }))));
    svg.append(s("text", { x: xs[i], y: y0 + 28, "text-anchor": i === 0 ? "start" : "middle", text: label }));
  });
  return svg;
}

function featureSummary(f) {
  if (f.done) return f.lane === "small" ? "Small change, on main" : `All ${f.tickets.length} ticket(s) on main`;
  if (f.steps.approval.state === "owner") return "Waiting for your approval";
  if (f.lane === "small") {
    const current = stationsOf(f).find(([k]) => f.steps[k].state !== "done");
    return current ? `Small change. ${current[1]}: ${STATE_WORDS[f.steps[current[0]].state]}` : "Small change, approved";
  }
  if (f.tickets.length) return `${f.merged} of ${f.tickets.length} ticket(s) on main`;
  const current = MAIN_STATIONS.find(([k]) => f.steps[k].state !== "done");
  return current ? `${current[1]}: ${STATE_WORDS[f.steps[current[0]].state]}` : "";
}

function renderFeatures() {
  const st = view.state;
  const list = st.features.map((f) => h("article", { class: "line", "data-done": String(f.done) },
    h("div", { class: "line-head" },
      h("h3", { text: f.feature }),
      h("p", {}, featureSummary(f), f.lastActivity ? ". Last commit " : "", f.lastActivity ? time(f.lastActivity) : "")),
    h("div", { class: "track" }, trackSvg(f))));
  $("#features").replaceChildren(...(list.length ? list : [h("p", { class: "empty", text:
    "No features yet. A feature's line appears here as soon as its branch exists or its spec is on main." })]));

  const g = st.gateChanges;
  $("#gate-change").replaceChildren(...(g ? [h("div", { class: "gate-change" },
    lamp(!g.review ? "active" : g.review.weakens ? "failed" : "owner"),
    h("p", {}, `Proposed gate change, ${g.files.length} file(s): `,
      !g.review ? "not reviewed yet." : g.review.weakens ? `the reviewer found ${g.review.weakens} weakening(s).` : "reviewed, nothing weakened. Apply it in your own terminal when you agree."),
    h("button", { type: "button", class: "link-button", text: "Details", on: { click: () => openGateChange(g) } }))] : []));
}

// ---------- agents ----------

function agentState(a) {
  if (a.errors && !a.finished && !a.active) return "failed";
  if (a.active) return "active";
  return a.finished || a.session ? "done" : "todo";
}

function reviewerRow(se) {
  const r = se.reviewer;
  const st = se.active && !r.decision ? "active" : r.decision === "fail" ? "failed" : r.decision ? "done" : "todo";
  const verdict = { active: "reviewing now", failed: "failed", done: "passed", todo: "" }[st];
  return h("li", {}, h("button", { type: "button", class: "row-button", on: { click: () => openSession(se.session, null, `${r.name} reviewer: ${r.target ?? ""}`) } },
    lamp(st),
    h("span", { class: "row-body" },
      h("span", { class: "row-title", text: `${r.name}` }), " ", r.target ?? se.branch ?? "",
      h("span", { class: "row-meta" }, h("br"),
        `${se.models.map(shortModel).join(", ") || r.model || ""}${verdict ? `, ${verdict}` : ""}, ${se.toolCalls} tool calls, ${tokens(se.tokens)} tokens, `, time(se.updated)))));
}

function renderSessions() {
  const reviewerRuns = view.sessions.filter((se) => se.reviewer);
  const items = view.sessions.filter((se) => !se.reviewer).map((se) => {
    const name = se.title ?? `Session ${se.session.slice(0, 8)}`;
    const head = h("button", { type: "button", class: "row-button", "data-state": se.active ? "active" : "todo", on: { click: () => openSession(se.session, null, name) } },
      lamp(se.active ? "active" : "todo"),
      h("span", { class: "row-body" },
        h("span", { class: "row-title", text: name }),
        h("span", { class: "row-meta" }, h("br"),
          `Main session on ${se.branch ?? "?"}, ${se.models.map(shortModel).join(", ") || "model unknown"}, ${se.toolCalls} tool calls, ${tokens(se.tokens)} tokens, updated `, time(se.updated)),
        se.recent.at(-1) ? h("span", { class: "recent", "data-error": String(se.recent.at(-1).error) }, h("br"), `${se.recent.at(-1).name}: ${se.recent.at(-1).summary ?? ""}`) : null));
    const prompt = se.prompts.at(-1);
    const subs = se.subagents.map((a) => h("li", {},
      h("button", { type: "button", class: "row-button", on: { click: () => openSession(se.session, a.agentId, `${a.type}: ${a.description}`) } },
        lamp(agentState(a)),
        h("span", { class: "row-body" },
          h("span", { class: "row-title", text: a.type.replace(/^workflow-gates:/, "") }), " ", a.description,
          h("span", { class: "row-meta" }, h("br"),
            `${a.models.map(shortModel).join(", ") || "model unknown"}, ${a.toolCalls} tool calls, ${tokens(a.tokens)} tokens`,
            a.errors ? `, ${a.errors} failed or blocked` : "", a.active ? ", working now" : a.finished ? ", finished" : "",
            ", ", time(a.updated)),
          a.recent.at(-1) ? h("span", { class: "recent", "data-error": String(a.recent.at(-1).error) }, h("br"), `${a.recent.at(-1).name}: ${a.recent.at(-1).summary ?? ""}`) : null))));
    return h("section", { class: "session" }, head,
      prompt ? h("blockquote", { text: prompt }) : null,
      subs.length ? h("ul", { class: "subagents", "aria-label": "Subagents" }, subs) : null);
  });
  const recent = items.slice(0, 4), older = items.slice(4);
  const rvRecent = reviewerRuns.slice(0, 6), rvOlder = reviewerRuns.slice(6);
  const reviewers = reviewerRuns.length ? h("section", { class: "session reviewer-runs" },
    h("h3", { text: "Reviewers" }),
    h("p", { class: "quiet", text: "Separate read-only Claude sessions the review scripts start. No agent controls them." }),
    h("ul", { class: "subagents" }, rvRecent.map(reviewerRow)),
    rvOlder.length ? h("details", { class: "older" }, h("summary", { text: `${rvOlder.length} earlier reviewer run(s)` }), h("ul", { class: "subagents" }, rvOlder.map(reviewerRow))) : null) : null;
  $("#sessions").replaceChildren(...(items.length || reviewers ? [
    ...recent,
    older.length ? h("details", { class: "older" }, h("summary", { text: `${older.length} older session(s)` }), ...older) : null,
    reviewers,
  ].filter(Boolean) : [h("p", { class: "empty", text: "No Claude Code sessions in this project in the last 2 days. Start one in the project folder and it shows up here." })]));
}

// ---------- gate log ----------

const DECISION = {
  allow: ["Allowed", "done"], pass: ["Passed", "done"], block: ["Blocked", "failed"], fail: ["Failed", "failed"], refused: ["Refused", "failed"],
};

function who(e) {
  if (e.reviewer) return `${e.reviewer} reviewer`;
  if (e.kind === "owner") return "You";
  if (["review", "merge", "gates"].includes(e.kind)) return "Script";
  if (e.agentType) return e.agentType.replace(/^workflow-gates:/, "");
  if (e.agent) return "Subagent";
  return e.kind === "stop" && e.hook === "SubagentStop" ? "Subagent" : "Main session";
}

function what(e) {
  switch (e.kind) {
    case "tool": return [e.tool === "Agent" || e.tool === "Task" ? `Start ${e.target}${e.model ? ` on ${e.model}` : ""}` : e.tool, e.tool === "Agent" || e.tool === "Task" ? e.detail : e.detail ?? null, e.tool === "Agent" || e.tool === "Task" ? null : e.target];
    case "stop": return [e.hook === "SubagentStop" ? "Subagent finishing (tests must pass)" : "Finishing (tests must pass)", null, e.target];
    case "owner": return ["Owner command", null, e.target];
    case "session": return [`Session ${e.source ?? "started"}`, e.warnings?.length ? `${e.warnings.length} setup warning(s)` : null, null];
    case "review": return e.script === "reviewer" ? [`${e.stage === "spec" ? "Spec review" : "Code review"} by ${e.reviewer}`, e.model ? `on ${e.model}` : null, e.target] : [e.script, null, e.target];
    case "merge": return [`Merge into main`, null, e.target];
    case "gates": return ["Apply gate change", null, null];
    default: return [e.kind, null, e.target];
  }
}

function matchesFilter(e) {
  if (view.filter === "block") return ["block", "fail", "refused"].includes(e.decision);
  if (view.filter === "owner") return ["owner", "review", "merge", "gates"].includes(e.kind);
  return true;
}

function eventRow(e) {
  const [title, sub, code] = what(e);
  const [word, state] = DECISION[e.decision] ?? [e.decision ?? "", "todo"];
  const reason = e.reason ?? "";
  return h("tr", { "data-decision": e.decision ?? "" },
    h("td", { class: "when" }, time(e.at, clock(e.at))),
    h("td", { class: "who", text: who(e) }),
    h("td", { class: "what" }, h("span", { text: title }), sub ? h("span", { class: "quiet", text: ` ${sub}` }) : null, code ? h("span", { class: "mono", text: code }) : null),
    h("td", {}, e.decision ? h("span", { class: "verdict", "data-state": state }, lamp(state), word) : null),
    h("td", { class: "reason" }, !reason ? null : reason.length < 140 ? reason
      : h("details", {}, h("summary", { text: clip(reason.split("\n")[0], 120) }), h("pre", { text: reason }))));
}

function renderEvents() {
  const rows = view.events.filter(matchesFilter).slice(-300).reverse();
  $("#events").replaceChildren(rows.length
    ? h("table", { class: "events" },
      h("thead", {}, h("tr", {}, ["Time", "Who", "What", "Result", "Why"].map((t) => h("th", { scope: "col", text: t })))),
      h("tbody", {}, rows.map(eventRow)))
    : h("p", { class: "empty", text: view.events.length
      ? "Nothing matches this filter in the last 2 days."
      : "No gate decisions recorded yet. They appear as soon as an agent uses a tool in this project." }));
}

// Redraw a part only when its data changed, so keyboard focus and open details survive polling.
const drawn = {};
function renderIfChanged(name, data, fn) {
  const key = JSON.stringify(data);
  if (drawn[name] === key) return;
  drawn[name] = key;
  fn();
}

function render() {
  const { at, ...state } = view.state;
  renderIfChanged("top", [state.project, state.main, state.health, state.plugin], renderTop);
  renderIfChanged("features", [state.features, state.gateChanges], renderFeatures);
  renderIfChanged("sessions", view.sessions, renderSessions);
  renderIfChanged("events", [view.events.length, view.events.at(-1), view.filter], renderEvents);
  tickLive();
}

// ---------- drawer ----------

let returnFocus = null;

function openDrawer(title, fill, refresh = null) {
  const drawer = $("#drawer");
  if (drawer.hidden) returnFocus = document.activeElement;
  $("#drawer-title").textContent = title;
  view.drawer = { refresh: refresh ? async () => fill(await refresh()) : null };
  const body = $("#drawer-body");
  body.replaceChildren(h("p", { class: "quiet", text: "Loading…" }));
  drawer.hidden = false;
  drawer.focus();
  Promise.resolve(refresh ? refresh() : null).then(fill).catch((err) => body.replaceChildren(h("p", { text: `Couldn't load this: ${err.message}` })));
}

function closeDrawer() {
  $("#drawer").hidden = true;
  view.drawer = null;
  returnFocus?.focus?.();
}

const facts = (pairs) => h("dl", { class: "facts" }, pairs.filter(([, v]) => v !== null && v !== undefined && v !== "").flatMap(([k, v]) => [h("dt", { text: k }), h("dd", {}, v)]));
const block = (title, ...kids) => h("section", {}, h("h3", { text: title }), ...kids);

function reportList(list) {
  if (!list?.length) return null;
  const box = h("div", {});
  return block("Review reports",
    h("p", {}, list.map((r, i) => [i ? ", " : "", h("button", { type: "button", class: "link-button", text: r.file, on: {
      click: async () => {
        box.replaceChildren(h("p", { class: "quiet", text: "Loading…" }));
        try {
          const { text } = await get(`/api/report?dir=${encodeURIComponent(r.dir)}&file=${encodeURIComponent(r.file)}`);
          box.replaceChildren(h("pre", { class: "report", text }));
        } catch (err) { box.replaceChildren(h("p", { text: err.message })); }
      } } })])), box);
}

/** Each AI reviewer: its verdict, its report and its full session. */
function reviewersBlock(reviewers, dir, what) {
  const box = h("div", {});
  const words = { done: "passed", failed: "blocked the merge", todo: "didn't run" };
  return block("Reviewers",
    h("ul", { class: "reviewers" }, reviewers.map((r) => {
      const st = reviewerState(r);
      return h("li", {},
        h("span", { class: "verdict", "data-state": st }, lamp(st), r.name),
        h("span", { class: "quiet", text: ` ${r.model ?? ""}${r.advisory ? ", advice only" : ""}: ${st === "done" && r.advisory && /^[1-9]/.test(r.detail ?? "") ? "passed, with advice" : words[st]}` }),
        h("p", { class: "quiet", text: r.detail + (r.sessionId && view.usage?.bySession?.[r.sessionId] != null ? ` This run: ${tokens(view.usage.bySession[r.sessionId])} weighted tokens.` : "") }),
        h("p", {},
          r.report && dir ? h("button", { type: "button", class: "link-button", text: "Report", on: { click: () => showReport(box, dir, r.report) } }) : null,
          r.report && dir && r.sessionId ? "  " : null,
          r.sessionId ? h("button", { type: "button", class: "link-button", text: "Everything it did", on: { click: () => openSession(r.sessionId, null, `${r.name} reviewer: ${what}`) } }) : null));
    })), box);
}

async function showReport(box, dir, file) {
  box.replaceChildren(h("p", { class: "quiet", text: "Loading…" }));
  try {
    const { text } = await get(`/api/report?dir=${encodeURIComponent(dir)}&file=${encodeURIComponent(file)}`);
    box.replaceChildren(h("pre", { class: "report", text }));
  } catch (err) { box.replaceChildren(h("p", { text: err.message })); }
}

function eventsFor(match) {
  const list = view.events.filter(match).slice(-40).reverse();
  return list.length ? block("Gate decisions here", h("table", { class: "events" }, h("tbody", {}, list.map(eventRow)))) : null;
}

const inside = (cwd, dir) => !!dir && !!cwd && (cwd === dir || cwd.startsWith(`${dir}/`) || cwd.startsWith(`${dir}\\`));

function openStep(f, key, label) {
  const st = f.steps[key];
  const body = [
    facts([["State", STATE_WORDS[st.state]], ["Detail", st.detail], ["Spec", h("code", { text: f.spec })], ["Spec version", f.blob ? h("code", { text: f.blob.slice(0, 12) }) : null],
      ["Feature branch", f.branch], ["Worktree", f.worktree ? h("code", { text: f.worktree }) : null]]),
  ];
  if (key === "approval" && st.state === "owner") body.push(block("What to do", h("p", {}, "Read the brief the orchestrator gave you, then type ", h("code", { text: `approve ${f.feature}` }), " in Claude Code. Approving happens only there, never on this page.")));
  if ((key === "approval" || key === "specReview") && f.ownerDecisions) body.push(block("Owner decisions in this spec version", h("pre", { text: f.ownerDecisions })));
  if (key === "tickets") body.push(block("Tickets", h("ul", {}, f.tickets.map((t) => h("li", {}, h("code", { text: t.file ?? t.branch }))))));
  if (key === "specReview" || key === "ticketsReview") {
    if (key === "specReview" && f.specReviewers?.length) body.push(reviewersBlock(f.specReviewers, f.specReviewDir, `spec of ${f.feature}`));
    body.push(reportList(f.reports.filter((r) => r.dir.startsWith(key === "specReview" ? "spec-" : "tickets-"))));
    const sid = f.reviewSessions?.[key === "specReview" ? "spec" : "tickets"];
    if (sid && !(key === "specReview" && f.specReviewers?.length)) body.push(h("p", {}, h("button", { type: "button", class: "link-button", text: "Everything the reviewer did", on: { click: () => openSession(sid, null, `${label}: ${f.feature}`) } })));
  }
  body.push(eventsFor((e) => e.target === f.feature || e.target?.endsWith?.(` ${f.feature}`) || inside(e.cwd, f.worktree)));
  openDrawer(`${f.feature}: ${label}`, () => $("#drawer-body").replaceChildren(...body.filter(Boolean)));
}

function openTicket(f, t, which) {
  const st = ticketSteps(t)[which];
  const body = [
    facts([["State", STATE_WORDS[st.state]], ["Detail", st.detail], ["Ticket", t.file ? h("code", { text: t.file }) : "none"], ["Branch", h("code", { text: t.branch })],
      ["Worktree", t.worktree ? h("code", { text: t.worktree }) : null], ["Last commit", t.commit ? `${t.commit.hash} "${t.commit.subject}", ${ago(t.commit.at)}` : null],
      ["Compared with main", t.exists ? `${t.ahead} ahead, ${t.behind} behind` : null], ["Tests last passed", t.lastGreen ? ago(t.lastGreen) : t.worktree ? "not recorded" : null],
      ["Tokens", (() => {
        const n = view.usage?.features?.find((x) => x.feature === f.feature)?.tickets?.[t.nn];
        return n ? `${tokens(n)} weighted in the last ${view.usage.days} day(s): building and its reviews` : null;
      })()]]),
  ];
  if (t.review?.reviewers?.length) body.push(reviewersBlock(t.review.reviewers, t.tree, `${f.feature} ${t.nn}`.trim()));
  if (t.review?.failed?.length) body.push(block("Checks that failed", h("ul", {}, t.review.failed.map((x) => h("li", {}, h("pre", { text: x }))))));
  body.push(reportList(t.reports));
  body.push(eventsFor((e) => e.target === t.branch || e.branch === t.branch || inside(e.cwd, t.worktree)));
  openDrawer(f.lane === "small" ? `${f.feature}: the change` : `${f.feature}, ticket ${t.nn}`, () => $("#drawer-body").replaceChildren(...body.filter(Boolean)));
}

function openGateChange(g) {
  openDrawer("Proposed gate change", () => $("#drawer-body").replaceChildren(...[
    facts([["Files", h("ul", {}, g.files.map((x) => h("li", {}, h("code", { text: x }))))], ["Review", !g.review ? "not reviewed yet" : `${g.review.weakens} weakening(s), ${ago(g.review.at)}`]]),
    block("What to do", h("p", { text: g.review && !g.review.weakens
      ? "Read the reviewer's summary below. If you agree, run apply-gates.mjs in your own terminal (not inside Claude)."
      : g.review ? "The reviewer says this loosens a check. Read why below; apply it only if you agree, with --accept-weakening."
        : "The operator runs review-gates.mjs first." })),
    reportList(g.reports),
  ].filter(Boolean)));
}

function stepItem(st, sessionId, headless) {
  const head = (title, extra) => h("div", { class: "step-head" }, title, extra ?? null, h("span", { class: "time" }, time(st.at, clock(st.at))));
  if (st.kind === "prompt") return h("li", { class: "prompt" }, head(h("strong", { text: headless ? "Prompt from the review script" : "You" })), h("p", { text: st.text }));
  if (st.kind === "brief") return h("li", { class: "prompt" }, head(h("strong", { text: "Brief from the orchestrator" })), h("p", { text: st.text }));
  if (st.kind === "say") return h("li", { class: "say" }, head(h("span", { text: "Said" })), h("p", { text: clip(st.text, 1200) }));
  const state = !st.result ? "active" : st.result.error ? "failed" : "done";
  const isAgent = !!st.agentType;
  return h("li", { class: state === "failed" ? "error" : "" },
    head(h("span", { class: "verdict", "data-state": state }, lamp(state), st.name),
      isAgent && st.agentId ? h("button", { type: "button", class: "link-button", text: "Open this subagent", on: { click: () => openSession(sessionId, st.agentId, `${st.agentType}: ${st.description}`) } }) : null),
    h("pre", { text: isAgent ? `${st.agentType}${st.model ? ` on ${st.model}` : ""}: ${st.description}` : st.summary ?? "" }),
    st.result?.error ? h("pre", { text: clip(st.result.text, 1500) }) : null);
}

function openSession(id, agentId, title) {
  const url = `/api/session?id=${encodeURIComponent(id)}${agentId ? `&agent=${encodeURIComponent(agentId)}` : ""}`;
  openDrawer(title, (t) => {
    if (!t) return;
    const body = $("#drawer-body");
    const atBottom = body.parentElement.scrollTop + body.parentElement.clientHeight >= body.parentElement.scrollHeight - 40;
    const steps = t.steps.slice(-250);
    body.replaceChildren(
      facts([["Folder", t.cwd ? h("code", { text: t.cwd }) : null], ["Branch", t.branch], ["Models", t.models.map(shortModel).join(", ")],
        ["Started", t.first ? new Date(t.first).toLocaleString() : null], ["Last activity", t.last ? ago(t.last) : null],
        ["Tokens", usageLine(t.usage)],
        ["Steps", t.steps.length > steps.length ? `showing the last ${steps.length} of ${t.steps.length}` : String(t.steps.length)]]),
      h("ol", { class: "steps" }, steps.map((st) => stepItem(st, id, !!t.entrypoint && t.entrypoint !== "cli"))));
    if (atBottom) body.parentElement.scrollTop = body.parentElement.scrollHeight;
  }, () => get(url));
}

// ---------- token use ----------

/** "1.2M weighted (output 40k, cache read 900k, ...)" for one transcript's usage by model. */
function usageLine(byModel) {
  const t = { input: 0, cacheWrite: 0, cacheRead: 0, output: 0, weighted: 0 };
  for (const u of Object.values(byModel ?? {})) for (const k of Object.keys(t)) t[k] += u[k] ?? 0;
  if (!t.weighted) return null;
  return `${tokens(Math.round(t.weighted))} weighted (fresh input ${tokens(t.input)}, cache writes ${tokens(t.cacheWrite)}, cache reads ${tokens(t.cacheRead)}, output ${tokens(t.output)})`;
}

/** A rail's filled part. Set through the style property: the page's CSP refuses style attributes. */
function railFill(percent) {
  const el = h("span", {});
  el.style.width = `${percent}%`;
  return el;
}

function meters(rows) {
  const max = Math.max(...rows.map((r) => r.value), 1);
  return h("ul", { class: "meters" }, rows.map((r) => h("li", { class: "meter" },
    h("span", { class: "name", title: r.name, text: r.name }),
    h("span", { class: "rail", "aria-hidden": "true" }, railFill(Math.max(1, Math.round((r.value / max) * 100)))),
    h("span", { class: "num", text: tokens(r.value) }),
    r.sub ? h("span", { class: "sub", text: r.sub }) : null)));
}

const STAGE_ORDER = ["Planning", "Plan reviews", "Building", "Code reviews", "Operating", "Coordination", "Gate changes", "Gate reviews", "Reviews", "Other agents"];

function renderUsage() {
  const u = view.usage;
  const box = $("#usage");
  if (!u) return;
  if (u.error) return box.replaceChildren(h("p", { text: `Can't count tokens: ${u.error}` }));
  if (!u.sessions) return box.replaceChildren(h("p", { class: "empty", text: "No sessions in this period." }));
  const w = u.weights;
  const stages = Object.entries(u.byStage).sort((a, b) => STAGE_ORDER.indexOf(a[0]) - STAGE_ORDER.indexOf(b[0]));
  box.replaceChildren(...[
    h("p", { class: "usage-total" }, h("strong", { text: tokens(u.total.weighted) }), h("span", { class: "quiet", text: `weighted tokens, ${u.sessions} session(s)` })),
    h("p", { class: "quiet", text: `Each token counted at its price relative to a fresh input token: cache reads ${w.cacheRead}x, cache writes ${w.cacheWrite5m}x or ${w.cacheWrite1h}x, output ${w.output}x. Opus also costs more per token than Sonnet or Haiku.` }),
    h("h3", { text: "By model" }),
    meters(Object.entries(u.byModel).map(([m, x]) => ({ name: shortModel(m) || m, value: x.weighted, sub: `output ${tokens(x.output)}, cache reads ${tokens(x.cacheRead)}` }))),
    h("h3", { text: "By stage" }),
    meters(stages.map(([name, value]) => ({ name, value }))),
    u.reviewers.length ? [
      h("h3", { text: "Reviewers" }),
      h("table", {},
        h("thead", {}, h("tr", {}, h("th", { text: "Reviewer" }), h("th", { class: "n", text: "Runs" }), h("th", { class: "n", text: "Blocked" }), h("th", { class: "n", text: "Per run" }), h("th", { class: "n", text: "Total" }))),
        h("tbody", {}, u.reviewers.map((r) => h("tr", {},
          h("td", {}, r.name, h("br"), h("span", { class: "quiet", text: `${r.stage.toLowerCase()}${r.models.length ? `, ${r.models.map(shortModel).join(", ")}` : ""}` })),
          h("td", { class: "n", text: String(r.runs) }),
          h("td", { class: "n", text: String(r.blocked) }),
          h("td", { class: "n", text: tokens(r.perRun) }),
          h("td", { class: "n", text: tokens(r.weighted) }))))),
      h("p", { class: "quiet", text: "Blocked: runs that held up a spec or a merge. A reviewer that costs a lot and rarely blocks is the first to limit with paths or a cheaper model." }),
    ] : null,
    u.features.length ? [
      h("h3", { text: "By feature" }),
      meters(u.features.map((f) => ({
        name: f.feature, value: f.weighted,
        sub: Object.keys(f.tickets).length ? `tickets: ${Object.entries(f.tickets).sort().map(([nn, v]) => `${nn} ${tokens(v)}`).join(", ")}` : null,
      }))),
      u.unassigned ? h("p", { class: "quiet", text: `${tokens(u.unassigned)} more went to coordination in the main checkout, not to one feature.` }) : null,
    ] : null,
  ].flat().filter(Boolean));
}

// ---------- wiring ----------

$("#drawer-close").addEventListener("click", closeDrawer);
document.addEventListener("keydown", (e) => { if (e.key === "Escape" && !$("#drawer").hidden) closeDrawer(); });
for (const b of document.querySelectorAll("[data-filter]")) {
  b.addEventListener("click", () => {
    view.filter = b.dataset.filter;
    for (const x of document.querySelectorAll("[data-filter]")) x.setAttribute("aria-pressed", String(x === b));
    drawn.events = null;
    renderEvents();
  });
}
for (const b of document.querySelectorAll("[data-days]")) {
  b.addEventListener("click", () => {
    view.usageDays = Number(b.dataset.days);
    for (const x of document.querySelectorAll("[data-days]")) x.setAttribute("aria-pressed", String(x === b));
    $("#usage").replaceChildren(h("p", { class: "empty", text: "Counting…" }));
    loadUsage();
  });
}
// ---------- stop ----------

let stopped = false;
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
setInterval(() => { if (!stopped) tickLive(); }, 1000);
refresh();
