/* Kavalo console: vanilla JS, talks to /api/v1 with the signed-in session. */
(() => {
  const $ = (s, el = document) => el.querySelector(s);
  const $$ = (s, el = document) => [...el.querySelectorAll(s)];
  const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  const view = $("#view");
  const state = { view: "dashboard", project: localStorage.getItem("cad.project") || "", members: [], projects: [] };
  const COLORS = ["#8a6a1e", "#b77c05", "#c2456e", "#7a55d6", "#a0522d", "#6b7a3a", "#c44a63", "#3a6fc4"];
  const colorFor = (s) => COLORS[[...String(s)].reduce((a, c) => a + c.charCodeAt(0), 0) % COLORS.length];
  const initials = (n) => String(n || "?").replace(/^@/, "").split(/[\s._-]+/).map((x) => x[0]).join("").slice(0, 2).toUpperCase();
  const STATUS_LABEL = { backlog: "Backlog", todo: "To do", in_progress: "In progress", review: "Review", blocked: "Blocked", done: "Done", canceled: "Canceled" };
  const STATUS_PILL = { in_progress: "blue", review: "yellow", done: "green", blocked: "red", todo: "", backlog: "", canceled: "" };

  // ───────────── API ─────────────
  async function api(path, opts = {}) {
    const res = await fetch("/api/v1" + path, {
      method: opts.method || (opts.body ? "POST" : "GET"),
      headers: { "content-type": "application/json", "x-kavalo-console": "1" },
      body: opts.body ? JSON.stringify(opts.body) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      if (res.status === 401) location.reload();
      const err = new Error(data.message || res.statusText);
      err.hint = data.hint;
      throw err;
    }
    return data;
  }
  const call = async (tool, args = {}) => (await api("/tools/" + tool, { body: args })).result;

  function toast(msg, kind = "") {
    const t = document.createElement("div");
    t.className = "toast " + kind;
    t.textContent = msg;
    $("#toasts").appendChild(t);
    setTimeout(() => t.remove(), kind === "err" ? 6000 : 3200);
  }
  const fail = (e) => toast(e.message + (e.hint ? " — " + e.hint : ""), "err");
  async function act(fn, okMsg) {
    try {
      const r = await fn();
      if (okMsg) toast(typeof okMsg === "function" ? okMsg(r) : okMsg, "ok");
      return r;
    } catch (e) {
      fail(e);
      return null;
    }
  }

  function modal(html) {
    $("#modal-body").innerHTML = html;
    $("#modal").hidden = false;
    return $("#modal-body");
  }
  const closeModal = () => ($("#modal").hidden = true);
  $("#modal").addEventListener("click", (e) => {
    if (e.target.id === "modal" || e.target.dataset.close !== undefined) closeModal();
  });
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      closeModal();
      $("#drawer").hidden = true;
    }
    if (e.key === "/" && !["INPUT", "TEXTAREA"].includes(document.activeElement.tagName)) {
      e.preventDefault();
      $("#global-search").focus();
    }
  });

  const avatar = (handle, name) => `<span class="who" title="${esc(name || handle)}" style="background:${colorFor(handle)}">${esc(initials(name || handle))}</span>`;
  const spark = (vals, color = "#f4eedc", fill = false) => {
    if (!vals.length) return "";
    const max = Math.max(...vals, 1), min = Math.min(...vals, 0);
    const pts = vals.map((v, i) => `${(i / Math.max(vals.length - 1, 1)) * 100},${36 - ((v - min) / (max - min || 1)) * 32}`).join(" ");
    return `<svg class="spark" viewBox="0 0 100 40" preserveAspectRatio="none">${fill ? `<polygon points="0,40 ${pts} 100,40" fill="${color}" opacity=".12" stroke="none"/>` : ""}<polyline points="${pts}" stroke="${color}" stroke-width="1.6" fill="none" vector-effect="non-scaling-stroke"/></svg>`;
  };
  const fmtTime = (iso) => new Date(iso).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });
  const fmtDay = (iso) => new Date(iso).toLocaleDateString([], { month: "short", day: "numeric" });
  const ago = (iso) => {
    const s = (Date.now() - new Date(iso).getTime()) / 1000;
    if (s < 60) return "just now";
    if (s < 3600) return Math.floor(s / 60) + "m ago";
    if (s < 86400) return Math.floor(s / 3600) + "h ago";
    return Math.floor(s / 86400) + "d ago";
  };

  async function loadBasics() {
    [state.projects, state.members] = await Promise.all([call("project_list"), call("member_list")]);
    if (!state.project || !state.projects.some((p) => p.key === state.project)) state.project = state.projects[0]?.key || "";
  }
  const projectSelect = (id = "proj-sel") =>
    `<select id="${id}" class="field" style="width:auto;min-width:200px">${state.projects.map((p) => `<option value="${esc(p.key)}" ${p.key === state.project ? "selected" : ""}>${esc(p.key)} · ${esc(p.name)}</option>`).join("")}</select>`;
  function bindProjectSelect(rerender) {
    const s = $("#proj-sel");
    if (s)
      s.onchange = () => {
        state.project = s.value;
        localStorage.setItem("cad.project", s.value);
        rerender();
      };
  }

  // ───────────── views ─────────────
  const views = {};

  views.dashboard = async () => {
    const [o, trend, brief, approvals] = await Promise.all([call("workspace_overview"), call("productivity_trend", { months: 11 }), call("assistant_brief"), api("/approvals?status=pending")]);
    const max = Math.max(...trend.series.map((s) => s.completed + s.planned), 1);
    const nextMeeting = o.upcoming_meetings[0];
    const doneSeries = trend.series.map((s) => s.completed);
    view.innerHTML = `
      ${approvals.length ? `<div class="alert"><span>⏳ <b>${approvals.length}</b> agent action${approvals.length > 1 ? "s" : ""} waiting for your approval</span><button class="btn sm dark" data-go="approvals">Review</button></div>` : ""}
      <div class="head-row"><div class="left"><span class="eyebrow"><i></i>KAVALO WORKSPACE · LIVE</span><h1 class="h1">${esc(o.greeting.split(",")[0])}, <em>${esc(o.greeting.split(",").slice(1).join(",").trim())}</em>.</h1></div>
        <div class="row"><span class="hand" style="font-size:18px">ship calmly ↘</span><button class="btn green" data-go="board">Open board</button></div></div>
      <div class="tabs">${o.projects.slice(0, 3).map((p, i) => `<div class="tab ${i === 0 ? "dark" : i === 2 ? "white" : ""}" data-project="${esc(p.key)}">+ PROJECT ${String(i + 1).padStart(2, "0")} / ${esc(p.name)}</div>`).join("")}</div>
      <div class="dash-bar"><div><h2>${esc(o.greeting)}</h2><p>Track sprints, review live designs, and automate updates.</p></div>
        ${nextMeeting ? `<span class="chip-blue">${esc(nextMeeting.title)} — ${fmtTime(nextMeeting.starts_at)}</span>` : `<span class="chip-blue">No meetings today</span>`}</div>
      <div class="dash-body">
        <div class="grid">
          <div class="card stat-card"><span class="lab">Tasks Completed</span><span class="num">${o.tasks_completed.this_month}${o.tasks_completed.change ? `<span class="delta ${o.tasks_completed.change.startsWith("-") ? "neg" : ""}">${o.tasks_completed.change.startsWith("-") ? "" : "+"}${esc(o.tasks_completed.change)}</span>` : ""}</span><span class="sub">${o.tasks_completed.last_month} last month</span>${spark(doneSeries)}</div>
          <div class="card stat-card"><span class="lab">Active Projects</span><span class="num">${o.active_projects}<span class="delta">${o.open_tasks} open</span></span><span class="sub">${o.overdue} overdue · ${o.blocked} blocked</span></div>
          <div class="card stat-card"><span class="lab">Team Velocity</span><span class="num">${esc(o.team_velocity ?? "—")}</span><span class="sub">completed ÷ committed, last sprints</span>${spark(o.active_sprints.map((s) => s.progress), "#a855f7", true)}</div>
        </div>
        <div class="card trend-card">
          <h3>Productivity Trend <span class="legend"><span><i style="background:var(--blue)"></i>Completed</span><span><i style="background:var(--yellow)"></i>Planned</span></span></h3>
          <div class="row" style="margin:-4px 0 14px"><b style="font-size:18px">${trend.total_completed}</b><span class="pill green">${esc(trend.on_time_rate ?? "")} on time</span><span class="muted" style="font-size:12.5px">completed in ${trend.series.length} months</span></div>
          <div class="bars">${trend.series.map((s) => `<div class="bar" data-tip="${esc(s.month)}: ${s.completed} done · ${s.planned} planned"><div class="b" style="height:${(s.completed / max) * 100}%"></div><div class="y" style="height:${(s.planned / max) * 100}%"></div></div>`).join("")}</div>
          <div class="bar-labels">${trend.series.map((s) => `<span>${esc(s.label)}</span>`).join("")}</div>
        </div>
        <div class="grid" style="align-content:start">
          <div class="card"><h3>Meeting Scheduler <button class="btn sm" data-go="meetings">+</button></h3>
            ${o.upcoming_meetings.length ? o.upcoming_meetings.slice(0, 3).map((m) => `<div class="m-row"><span>${esc(m.title)}<br><span class="muted" style="font-size:11.5px">${fmtDay(m.starts_at)} · ${fmtTime(m.starts_at)}</span></span><span class="avs">${m.attendees.slice(0, 3).map((a) => `<b style="background:${colorFor(a.handle)}">${esc(initials(a.name))}</b>`).join("")}</span></div>`).join("") : `<div class="muted">Nothing scheduled.</div>`}
          </div>
          <div class="ai-card"><div class="t">✦ AI Assistant</div><p>Ready to summarize today's sprint?</p><div style="font-size:12.5px;opacity:.9;white-space:pre-line">${esc(brief.text)}</div>
            <div class="acts"><button data-ai="standup_report">Write standup</button><button data-ai="release_notes">Draft release notes</button><button data-ai="risk_scan">Flag blocked tasks</button><button data-go="assistant">Ask Kavalo AI ↗</button></div></div>
        </div>
      </div>
      <div class="grid" style="grid-template-columns:1.6fr 1fr;margin-top:16px">
        <div class="card" style="padding:0;overflow:hidden"><h3 style="padding:16px 18px 0">Project Progress</h3>
          <table><thead><tr><th>Project</th><th>Progress</th><th>Sprint</th><th>Status</th><th></th></tr></thead><tbody>
          ${o.projects.map((p) => `<tr><td><b>${esc(p.name)}</b> <span class="muted mono" style="font-size:11px">${esc(p.key)}</span></td><td><div class="row" style="flex-wrap:nowrap"><div class="progress" style="flex:1"><i style="width:${p.progress}%"></i></div><span class="muted" style="font-size:12px;width:36px">${p.progress}%</span></div></td><td>${p.active_sprint ? esc(p.active_sprint.name) + `<span class="muted" style="font-size:11.5px"> · ends ${fmtDay(p.active_sprint.end)}</span>` : "—"}</td><td>${p.locked ? `<span class="pill dark">Held by ${esc(p.locked.by)}</span>` : p.progress >= 100 ? `<span class="pill green">Done</span>` : p.progress >= 75 ? `<span class="pill blue">In Progress</span>` : `<span class="pill yellow">Review</span>`}</td><td><button class="btn sm" data-board="${esc(p.key)}">Board</button></td></tr>`).join("")}
          </tbody></table></div>
        <div class="card"><h3>Top risks <button class="btn sm" data-ai="risk_scan">Scan all</button></h3>
          ${o.top_risks.length ? o.top_risks.map(riskRow).join("") : `<div class="muted">No risks flagged. Calm seas.</div>`}</div>
      </div>`;
    $$("[data-ai]").forEach((b) => (b.onclick = () => runAssistant(b.dataset.ai)));
    $$("[data-board]").forEach((b) => (b.onclick = () => ((state.project = b.dataset.board), go("board"))));
    $$(".tab[data-project]").forEach((b) => (b.onclick = () => ((state.project = b.dataset.project), go("board"))));
  };

  const riskRow = (r) => `<div class="risk"><span class="pill ${r.severity === "high" ? "red" : r.severity === "medium" ? "yellow" : ""}">${esc(r.severity)}</span><span>${r.task ? `<a class="mono" data-task="${esc(r.task)}" style="cursor:pointer;text-decoration:underline">${esc(r.task)}</a> ` : ""}${esc(r.message.replace(r.task || "", "").trim())}</span><span class="sug">→ ${esc(r.suggestion)}</span></div>`;

  async function runAssistant(tool) {
    const project = state.project;
    const body = modal(`<h2 class="h1" style="font-size:32px;margin-bottom:12px">${tool === "standup_report" ? "Standup" : tool === "release_notes" ? "Release notes" : "Risk scan"}</h2><div class="muted">Working…</div>`);
    try {
      const args = tool === "release_notes" ? { project } : {};
      const r = await call(tool, args);
      if (tool === "risk_scan") body.innerHTML = `<h2 class="h1" style="font-size:32px;margin-bottom:6px">Risk scan</h2><p class="muted">${r.total} flag(s): ${Object.entries(r.by_kind).map(([k, v]) => `${v} ${k.replace(/_/g, " ")}`).join(", ") || "none"}</p>${r.risks.map(riskRow).join("") || '<div class="empty">Nothing to flag.</div>'}`;
      else body.innerHTML = `<div class="row" style="justify-content:space-between"><h2 class="h1" style="font-size:32px">${tool === "standup_report" ? "Standup" : "Release notes · " + esc(project)}</h2><button class="btn sm lime" id="copy-md">Copy markdown</button></div><pre class="md" style="margin-top:12px">${esc(r.markdown)}</pre>`;
      const c = $("#copy-md");
      if (c) c.onclick = () => navigator.clipboard.writeText(r.markdown).then(() => toast("Copied", "ok"));
    } catch (e) {
      body.innerHTML = `<div class="empty">${esc(e.message)}</div>`;
    }
  }

  // ───────────── board ─────────────
  views.board = async () => {
    if (!state.project) {
      view.innerHTML = `<div class="empty">No projects yet. Create one in Settings or with <code>project_create</code>.</div>`;
      return;
    }
    const [b, viewsList] = await Promise.all([call("board", { project: state.project }), call("view_run", {})]);
    const p = b.project;
    view.innerHTML = `
      <div class="head-row"><div class="left"><span class="eyebrow"><i></i>BOARD · ${esc(p.key)}</span><h1 class="h1">${esc(p.name)} <em>board</em></h1></div>
        <div class="row">${projectSelect()}<button class="btn ${p.locked ? "dark" : ""}" id="hold">${p.locked ? "Release to agents" : "Hold project"}</button><button class="btn lime" id="new-task">New task</button></div></div>
      ${p.locked ? `<div class="alert"><span>✋ You are holding <b>${esc(p.key)}</b>${p.locked.reason ? ` (${esc(p.locked.reason)})` : ""}. Agents can read it but their changes are refused.</span></div>` : ""}
      <div class="row" style="margin-bottom:14px">${viewsList.map((v) => `<button class="btn sm" data-q="${esc(v.query)}">${esc(v.name)}</button>`).join("")}<span class="muted" style="font-size:12.5px">Saved views · drag cards between columns</span></div>
      <div class="board">${b.columns.map((c) => `<div class="col" data-status="${c.status}"><div class="col-h"><span>${STATUS_LABEL[c.status]}</span><span class="pill">${c.tasks.length}</span></div>${(c.status === "done" || c.status === "canceled" ? [...c.tasks].sort((a, b) => String(b.completed_at ?? b.updated_at).localeCompare(String(a.completed_at ?? a.updated_at))).slice(0, 12) : c.tasks).map(taskCard).join("")}${(c.status === "done" || c.status === "canceled") && c.tasks.length > 12 ? `<button class="btn sm" data-q="project:${esc(p.key)} status:${c.status} sort:-completed">+${c.tasks.length - 12} more</button>` : ""}</div>`).join("")}</div>`;
    bindProjectSelect(() => views.board());
    $("#hold").onclick = async () => {
      const reason = p.locked ? null : prompt("Why are you holding it? (optional)") ?? "";
      if (reason === null && !p.locked) return;
      await act(() => api(`/projects/${p.key}/hold`, { body: { hold: !p.locked, reason } }), p.locked ? "Released to agents" : "Holding — agents paused here");
      views.board();
    };
    $("#new-task").onclick = () => newTaskModal();
    $$("[data-q]").forEach((b) => (b.onclick = () => searchModal(b.dataset.q)));
    bindDnD();
  };

  const taskCard = (t) => `<div class="tcard" draggable="true" data-task="${esc(t.id)}">
      <div class="tid"><span>${esc(t.id)}</span>${t.overdue ? '<span class="pill red">overdue</span>' : t.due ? `<span>${fmtDay(t.due)}</span>` : ""}</div>
      <div class="tt">${esc(t.title)}</div>
      <div class="meta"><span class="pill pri-${esc(t.priority)}">${esc(t.priority)}</span>${t.estimate != null ? `<span class="pill">${esc(t.estimate)}p</span>` : ""}${t.blocked ? '<span class="pill red">blocked</span>' : ""}${t.labels.slice(0, 2).map((l) => `<span class="pill">#${esc(l)}</span>`).join("")}${t.assignee ? avatar(t.assignee, t.assignee_name) : ""}</div></div>`;

  function bindDnD() {
    let dragId = null;
    $$(".tcard").forEach((c) => {
      c.ondragstart = (e) => {
        dragId = c.dataset.task;
        c.classList.add("dragging");
        e.dataTransfer.effectAllowed = "move";
      };
      c.ondragend = () => c.classList.remove("dragging");
    });
    $$(".col").forEach((col) => {
      col.ondragover = (e) => {
        e.preventDefault();
        col.classList.add("over");
      };
      col.ondragleave = () => col.classList.remove("over");
      col.ondrop = async (e) => {
        e.preventDefault();
        col.classList.remove("over");
        if (!dragId) return;
        await act(() => call("task_move", { id: dragId, status: col.dataset.status }), (r) => `${r.id} → ${STATUS_LABEL[r.status]}`);
        views.board();
      };
    });
  }

  function newTaskModal() {
    const body = modal(`<h2 class="h1" style="font-size:32px;margin-bottom:14px">New task</h2>
      <form id="nt" class="grid">
        <label class="lbl">Title<input class="field" name="title" required></label>
        <label class="lbl">Description<textarea class="field" name="description"></textarea></label>
        <div class="grid" style="grid-template-columns:repeat(3,1fr)">
          <label class="lbl">Project${projectSelect("nt-proj")}</label>
          <label class="lbl">Priority<select class="field" name="priority"><option>medium</option><option>urgent</option><option>high</option><option>low</option></select></label>
          <label class="lbl">Assignee<select class="field" name="assignee"><option value="">—</option>${state.members.map((m) => `<option value="${esc(m.handle)}">${esc(m.name)}</option>`).join("")}</select></label>
          <label class="lbl">Estimate (pts)<input class="field" name="estimate" type="number" min="0" max="100"></label>
          <label class="lbl">Due<input class="field" name="due" placeholder="fri, +3d, 2026-01-31"></label>
          <label class="lbl">Labels<input class="field" name="labels" placeholder="api, bug"></label>
        </div>
        <div class="row" style="justify-content:flex-end"><button class="btn" type="button" data-close>Cancel</button><button class="btn green">Create</button></div>
      </form>`);
    $("#nt", body).onsubmit = async (e) => {
      e.preventDefault();
      const f = new FormData(e.target);
      const args = { project: $("#nt-proj").value, title: f.get("title"), description: f.get("description") || undefined, priority: f.get("priority"), assignee: f.get("assignee") || undefined, estimate: f.get("estimate") ? Number(f.get("estimate")) : undefined, due: f.get("due") || undefined, labels: String(f.get("labels") || "").split(",").map((s) => s.trim()).filter(Boolean) };
      const r = await act(() => call("task_create", args), (r) => `Created ${r.id}`);
      if (r) {
        closeModal();
        refresh();
      }
    };
  }

  // ───────────── task drawer ─────────────
  async function openTask(id) {
    const d = $("#drawer");
    d.hidden = false;
    d.innerHTML = `<div class="muted">Loading ${esc(id)}…</div>`;
    let t;
    try {
      t = await call("task_get", { id });
    } catch (e) {
      d.innerHTML = `<div class="empty">${esc(e.message)}</div>`;
      return;
    }
    d.innerHTML = `
      <div class="row" style="justify-content:space-between"><span class="mono muted">${esc(t.id)} · ${esc(t.project)}</span><button class="btn sm" id="dclose">Close</button></div>
      <h2 contenteditable="true" id="d-title" spellcheck="false">${esc(t.title)}</h2>
      <div class="kv">
        <span>Status</span><select class="field" id="d-status">${Object.keys(STATUS_LABEL).map((s) => `<option value="${s}" ${s === t.status ? "selected" : ""}>${STATUS_LABEL[s]}</option>`).join("")}</select>
        <span>Priority</span><select class="field" id="d-pri">${["urgent", "high", "medium", "low"].map((p) => `<option ${p === t.priority ? "selected" : ""}>${p}</option>`).join("")}</select>
        <span>Assignee</span><select class="field" id="d-asg"><option value="">Unassigned</option>${state.members.map((m) => `<option value="${esc(m.handle)}" ${m.handle === t.assignee ? "selected" : ""}>${esc(m.name)}</option>`).join("")}</select>
        <span>Estimate</span><input class="field" id="d-est" type="number" value="${esc(t.estimate ?? "")}">
        <span>Due</span><input class="field" id="d-due" value="${esc(t.due ?? "")}" placeholder="fri, +3d, YYYY-MM-DD">
        <span>Sprint</span><span>${esc(t.sprint ?? "—")}</span>
        <span>Labels</span><input class="field" id="d-labels" value="${esc(t.labels.join(", "))}">
        <span>Created</span><span>${esc(t.created_by ?? "")} · ${fmtDay(t.created_at)}</span>
      </div>
      <label class="lbl">Description<textarea class="field" id="d-desc" style="min-height:120px">${esc(t.description)}</textarea></label>
      <div class="row" style="justify-content:flex-end;margin:10px 0 20px"><button class="btn danger" id="d-del">Delete</button><button class="btn green" id="d-save">Save changes</button></div>
      ${t.blocked_by.length ? `<h3 class="h2" style="margin:8px 0">Blocked by</h3>${t.blocked_by.map((b) => `<div class="m-row"><a class="mono" data-task="${esc(b.id)}" style="cursor:pointer">${esc(b.id)}</a><span>${esc(b.title)}</span><span class="pill ${STATUS_PILL[b.status]}">${STATUS_LABEL[b.status]}</span></div>`).join("")}` : ""}
      ${t.blocks.length ? `<h3 class="h2" style="margin:14px 0 8px">Blocks</h3>${t.blocks.map((b) => `<div class="m-row"><a class="mono" data-task="${esc(b.id)}" style="cursor:pointer">${esc(b.id)}</a><span>${esc(b.title)}</span></div>`).join("")}` : ""}
      <h3 class="h2" style="margin:18px 0 8px">Checklist <span class="muted" style="font-weight:400">${t.checklist.filter((c) => c.done).length}/${t.checklist.length}</span></h3>
      ${t.checklist.map((c, i) => `<label class="m-row" style="justify-content:flex-start;cursor:pointer"><input type="checkbox" data-chk="${i + 1}" ${c.done ? "checked" : ""}> ${esc(c.text)}</label>`).join("")}
      <form id="d-chk-add" class="row" style="margin-top:6px"><input class="field" placeholder="Add item" style="flex:1"><button class="btn sm">Add</button></form>
      <h3 class="h2" style="margin:20px 0 8px">Comments</h3>
      ${t.comments.map((c) => `<div class="cmt"><b>${esc(c.author ?? "")}</b><time>${ago(c.created_at)}</time><div>${esc(c.body)}</div></div>`).join("") || '<div class="muted" style="margin-bottom:8px">No comments yet.</div>'}
      <form id="d-cmt" class="grid"><textarea class="field" placeholder="Write a comment… @mention people" style="min-height:70px"></textarea><div class="row" style="justify-content:flex-end"><button class="btn dark sm">Comment</button></div></form>`;
    $("#dclose").onclick = () => (d.hidden = true);
    $("#d-save").onclick = async () => {
      const patch = {
        title: $("#d-title").innerText.trim(), status: $("#d-status").value, priority: $("#d-pri").value, assignee: $("#d-asg").value || null,
        estimate: $("#d-est").value === "" ? null : Number($("#d-est").value), due: $("#d-due").value.trim() || null,
        labels: $("#d-labels").value.split(",").map((s) => s.trim()).filter(Boolean), description: $("#d-desc").value,
      };
      const r = await act(() => call("task_update", { id: t.id, ...patch }), (r) => (Object.keys(r.changed).length ? `Saved: ${Object.keys(r.changed).join(", ")}` : "No changes"));
      if (r) {
        openTask(t.id);
        refresh();
      }
    };
    $("#d-del").onclick = async () => {
      if (!confirm(`Delete ${t.id}? You can undo it from Activity.`)) return;
      if (await act(() => call("task_delete", { id: t.id }), `Deleted ${t.id}`)) {
        d.hidden = true;
        refresh();
      }
    };
    $$("[data-chk]", d).forEach((c) => (c.onchange = () => act(() => call("task_checklist", { id: t.id, [c.checked ? "check" : "uncheck"]: [c.dataset.chk] }))));
    $("#d-chk-add").onsubmit = async (e) => {
      e.preventDefault();
      const v = $("input", e.target).value.trim();
      if (v && (await act(() => call("task_checklist", { id: t.id, add: [v] })))) openTask(t.id);
    };
    $("#d-cmt").onsubmit = async (e) => {
      e.preventDefault();
      const v = $("textarea", e.target).value.trim();
      if (v && (await act(() => call("task_comment", { id: t.id, body: v }), "Comment added"))) openTask(t.id);
    };
  }
  document.addEventListener("click", (e) => {
    const t = e.target.closest("[data-task]");
    if (t && !e.target.closest("select,input,button")) openTask(t.dataset.task);
    const g = e.target.closest("[data-go]");
    if (g) go(g.dataset.go);
  });

  // ───────────── search ─────────────
  async function searchModal(q) {
    const body = modal(`<h2 class="h1" style="font-size:30px">Search</h2><form id="sq" class="row" style="margin:12px 0"><input class="field mono" style="flex:1" value="${esc(q)}"><button class="btn dark">Run</button><button type="button" class="btn" id="save-view">Save as view</button></form><div id="sr"></div>`);
    const run = async (query) => {
      const box = $("#sr", body);
      try {
        const r = await call("task_search", { query });
        box.innerHTML = `<div class="muted" style="margin-bottom:8px">${r.total} match${r.total === 1 ? "" : "es"}${r.total > r.items.length ? `, showing ${r.items.length}` : ""}</div>
          <div class="card" style="padding:0;overflow:hidden"><table><tbody>${r.items.map((t) => `<tr data-task="${esc(t.id)}" style="cursor:pointer"><td class="mono" style="width:90px">${esc(t.id)}</td><td>${esc(t.title)}</td><td><span class="pill ${STATUS_PILL[t.status]}">${STATUS_LABEL[t.status]}</span></td><td><span class="pill pri-${t.priority}">${t.priority}</span></td><td>${t.assignee ? avatar(t.assignee, t.assignee_name) : ""}</td><td class="muted">${t.due ? fmtDay(t.due) : ""}</td></tr>`).join("") || '<tr><td class="muted">Nothing matches.</td></tr>'}</tbody></table></div>`;
      } catch (e) {
        box.innerHTML = `<div class="empty">${esc(e.message)}${e.hint ? `<br><span style="font-size:12px">${esc(e.hint)}</span>` : ""}</div>`;
      }
    };
    $("#sq", body).onsubmit = (e) => {
      e.preventDefault();
      run($("input", e.target).value);
    };
    $("#save-view", body).onclick = async () => {
      const name = prompt("Name this view");
      if (name) act(() => call("view_save", { name, query: $("#sq input", body).value }), `Saved "${name}"`);
    };
    $("#sr", body).addEventListener("click", () => closeModal());
    run(q);
  }
  $("#global-search").addEventListener("keydown", (e) => {
    if (e.key === "Enter" && e.target.value.trim()) {
      searchModal(e.target.value.trim());
      e.target.blur();
    }
  });
  $("#quick-add").onsubmit = async (e) => {
    e.preventDefault();
    const line = $("#quick-line").value.trim();
    if (!line) return;
    const r = await act(() => call("task_quick_add", { line, project: state.project || undefined }), (r) => `Added ${r.id}: ${r.title}${r.warnings?.length ? " (" + r.warnings.join(" ") + ")" : ""}`);
    if (r) {
      $("#quick-line").value = "";
      refresh();
    }
  };

  // ───────────── sprints ─────────────
  views.sprints = async () => {
    const sprints = await call("sprint_list", { project: state.project });
    const active = sprints.find((s) => s.status === "active");
    let rep = null;
    if (active) rep = await call("sprint_report", { project: state.project });
    view.innerHTML = `
      <div class="head-row"><div class="left"><span class="eyebrow"><i></i>SPRINTS · ${esc(state.project)}</span><h1 class="h1">${rep ? `${esc(rep.sprint)} is <em>${esc(rep.pace ?? "running")}</em>` : "No active sprint"}</h1></div>
        <div class="row">${projectSelect()}<button class="btn" id="sp-new">New sprint</button><button class="btn lime" id="sp-plan">Auto-plan next</button>${active ? `<button class="btn dark" id="sp-close">Close sprint</button>` : `<button class="btn green" id="sp-start">Start next</button>`}</div></div>
      ${rep ? `<div class="grid" style="grid-template-columns:2fr 1fr">
        <div class="card"><h3>Burndown <span class="legend"><span><i style="background:#5a523d"></i>Ideal</span><span><i style="background:var(--blue)"></i>Remaining</span></span></h3>${burndown(rep.burndown)}
          <div class="muted" style="font-size:12.5px">Day ${rep.day} of ${rep.days} · goal: ${esc(rep.goal || "—")}</div></div>
        <div class="grid" style="align-content:start">
          <div class="card stat-card"><span class="lab">Points</span><span class="num">${rep.points.done}/${rep.points.total}<span class="delta">${rep.progress}%</span></span><span class="sub">committed ${rep.points.committed}${rep.points.scope_change ? ` · scope ${rep.points.scope_change > 0 ? "+" : ""}${rep.points.scope_change}` : ""}</span></div>
          <div class="card stat-card"><span class="lab">Velocity (last 3)</span><span class="num">${rep.avg_velocity_last_3 ?? "—"}<span class="sub" style="font-weight:400">pts</span></span><span class="sub">cycle time ${rep.avg_cycle_days ?? "—"} days</span></div>
          <div class="card"><h3>By status</h3>${Object.entries(rep.by_status).map(([k, v]) => `<div class="m-row"><span>${STATUS_LABEL[k]}</span><b>${v}</b></div>`).join("")}</div>
        </div></div>
        <div class="card" style="margin-top:16px"><h3>At risk in this sprint</h3>${rep.at_risk.map(riskRow).join("") || '<div class="muted">Nothing at risk.</div>'}</div>` : ""}
      <div class="card" style="margin-top:16px;padding:0;overflow:hidden"><table><thead><tr><th>Sprint</th><th>Dates</th><th>Status</th><th>Points</th><th>Progress</th></tr></thead><tbody>
        ${sprints.map((s) => `<tr><td><b>${esc(s.name)}</b><div class="muted" style="font-size:12px">${esc(s.goal)}</div></td><td>${s.start ? fmtDay(s.start) : "—"} → ${s.end ? fmtDay(s.end) : "—"}</td><td><span class="pill ${s.status === "active" ? "blue" : s.status === "closed" ? "green" : ""}">${esc(s.status)}</span></td><td>${s.status === "closed" ? `${s.completed_points}/${s.committed_points}` : `${s.done_points}/${s.points}`}</td><td><div class="progress"><i style="width:${s.status === "closed" && s.committed_points ? Math.round((s.completed_points / s.committed_points) * 100) : s.progress}%"></i></div></td></tr>`).join("") || '<tr><td class="muted">No sprints yet.</td></tr>'}
      </tbody></table></div>`;
    bindProjectSelect(() => views.sprints());
    $("#sp-new").onclick = async () => {
      const goal = prompt("Sprint goal (optional)");
      if (goal === null) return;
      await act(() => call("sprint_create", { project: state.project, goal }), (r) => `Created ${r.name}`);
      views.sprints();
    };
    $("#sp-plan").onclick = async () => {
      const dry = await act(() => call("sprint_plan", { project: state.project, auto: true, dry_run: true, default_estimate: 3 }));
      if (!dry) return;
      const body = modal(`<h2 class="h1" style="font-size:30px">Plan ${esc(dry.sprint)}</h2><p class="muted">${dry.points}/${dry.capacity} pts · load ${esc(dry.load)}</p>
        <h3 class="h2" style="margin:12px 0 6px">Would add</h3>${dry.added.map((t) => `<div class="m-row"><span class="mono">${esc(t.id)}</span><span style="flex:1">${esc(t.title)}</span><span class="pill pri-${t.priority}">${t.priority}</span><span class="pill">${t.estimate}p</span></div>`).join("") || '<div class="muted">Nothing fits.</div>'}
        ${dry.skipped.length ? `<h3 class="h2" style="margin:14px 0 6px">Skipped</h3>${dry.skipped.slice(0, 12).map((s) => `<div class="m-row"><span class="mono">${esc(s.id)}</span><span class="muted">${esc(s.reason)}</span></div>`).join("")}` : ""}
        <div class="row" style="justify-content:flex-end;margin-top:16px"><button class="btn" data-close>Cancel</button><button class="btn green" id="do-plan" ${dry.added.length ? "" : "disabled"}>Plan these ${dry.added.length}</button></div>`);
      $("#do-plan", body).onclick = async () => {
        await act(() => call("sprint_plan", { project: state.project, auto: true, default_estimate: 3 }), (r) => r && `Planned ${r.added.length} tasks`);
        closeModal();
        views.sprints();
      };
    };
    const s = $("#sp-start");
    if (s) s.onclick = async () => (await act(() => call("sprint_start", { project: state.project }), (r) => `Started ${r.name}`)) && views.sprints();
    const c = $("#sp-close");
    if (c) c.onclick = async () => confirm("Close the active sprint? Unfinished tasks move to the next sprint.") && (await act(() => call("sprint_close", { project: state.project }), (r) => `Closed: ${r.completed_points} pts done, ${r.carried_over.length} carried over`)) && views.sprints();
  };

  function burndown(series) {
    const W = 600, H = 220, P = 28;
    const max = Math.max(...series.map((s) => Math.max(s.ideal, s.remaining ?? 0)), 1);
    const x = (i) => P + (i / Math.max(series.length - 1, 1)) * (W - P * 2);
    const y = (v) => H - P - (v / max) * (H - P * 2);
    const ideal = series.map((s, i) => `${x(i)},${y(s.ideal)}`).join(" ");
    const act = series.filter((s) => s.remaining != null).map((s, i) => `${x(i)},${y(s.remaining)}`).join(" ");
    const last = series.filter((s) => s.remaining != null).length - 1;
    return `<svg class="burn" viewBox="0 0 ${W} ${H}" preserveAspectRatio="none">
      ${[0, 0.5, 1].map((f) => `<line x1="${P}" x2="${W - P}" y1="${y(max * f)}" y2="${y(max * f)}" stroke="#262219"/><text x="4" y="${y(max * f) + 4}" font-size="10" fill="#7d8285" stroke="none">${Math.round(max * f)}</text>`).join("")}
      <polyline class="ideal" points="${ideal}" fill="none"/>
      ${act ? `<polygon points="${x(0)},${H - P} ${act} ${x(last)},${H - P}" fill="#f4eedc" opacity=".08" stroke="none"/><polyline class="act" points="${act}" fill="none"/><circle cx="${x(last)}" cy="${y(series[last].remaining)}" r="5" fill="#f4eedc" stroke="#fff" stroke-width="2"/>` : ""}
      ${series.map((s, i) => (i % Math.ceil(series.length / 7) === 0 ? `<text x="${x(i)}" y="${H - 8}" font-size="10" fill="#7d8285" stroke="none" text-anchor="middle">${fmtDay(s.day)}</text>` : "")).join("")}
    </svg>`;
  }

  // ───────────── canvas ─────────────
  views.canvas = async () => {
    const screens = await call("canvas_list", {});
    const sel = state.screen && screens.some((s) => s.id === state.screen) ? state.screen : screens[0]?.id;
    let detail = null, check = null;
    if (sel) [detail, check] = await Promise.all([call("canvas_get", { screen: sel }), call("canvas_check", { screen: sel })]);
    const tree = (list) => `<ul>${list.map((c) => `<li><b>${esc(c.type)}</b> ${esc(c.name)} <span class="st">[${esc((c.states || []).join(", "))}]</span> <span class="muted" style="font-size:11px">${esc(c.id)}</span>${c.children ? tree(c.children) : ""}</li>`).join("")}</ul>`;
    view.innerHTML = `
      <div class="head-row"><div class="left"><span class="eyebrow"><i></i>LIVE INTERFACE CANVAS</span><h1 class="h1">Screens that <em>check themselves</em>.</h1></div></div>
      <div class="grid" style="grid-template-columns:260px 1fr 1fr">
        <div class="card" style="align-self:start"><h3>Screens</h3>${screens.map((s) => `<div class="m-row" style="cursor:pointer;${s.id === sel ? "font-weight:600" : ""}" data-screen="${esc(s.id)}"><span>${esc(s.name)}<br><span class="muted" style="font-size:11.5px">${esc(s.project)} · v${s.version} · ${s.components} parts</span></span></div>`).join("") || '<div class="muted">No screens yet. Agents create them with canvas_upsert_screen.</div>'}</div>
        <div class="card">${detail ? `<h3>${esc(detail.name)} <span class="pill">v${detail.version}</span></h3><p class="muted" style="margin-top:-6px">${esc(detail.description)}</p><div class="tree">${tree(detail.components)}</div>` : ""}</div>
        <div class="card">${check ? `<h3>Auto-check states <span class="pill ${check.ok ? "green" : "red"}">${check.ok ? "all good" : check.issues.length + " issues"}</span></h3>
          <div class="row" style="margin:-2px 0 10px;font:12px var(--mono)"><span class="pill blue">Detect</span>→<span class="pill">Draft</span>→<span class="pill">Sync</span></div>
          ${check.issues.map((i) => `<div class="risk"><span class="pill ${i.severity === "error" ? "red" : i.severity === "warning" ? "yellow" : ""}">${i.severity}</span><span><b>${esc(i.component)}</b></span><span class="sug">${esc(i.message)}</span></div>`).join("")}
          ${check.issues.length ? `<button class="btn lime" id="cv-fix" style="margin-top:12px">Draft a fix task</button>` : ""}` : ""}</div>
      </div>`;
    $$("[data-screen]").forEach((r) => (r.onclick = () => ((state.screen = r.dataset.screen), views.canvas())));
    const f = $("#cv-fix");
    if (f) f.onclick = async () => (await act(() => call("canvas_check", { screen: sel, create_task: true }), (r) => `Created ${r.created_tasks[0]}`)) && views.canvas();
  };

  // ───────────── meetings ─────────────
  views.meetings = async () => {
    const list = await call("meeting_list", { days: 14 });
    view.innerHTML = `
      <div class="head-row"><div class="left"><span class="eyebrow"><i></i>MEETING SCHEDULER</span><h1 class="h1">Fewer, <em>better</em> meetings.</h1></div><button class="btn lime" id="mt-new">Schedule</button></div>
      <div class="card" style="padding:0;overflow:hidden"><table><thead><tr><th>When</th><th>Meeting</th><th>People</th><th>Project</th><th></th></tr></thead><tbody>
      ${list.map((m) => `<tr><td>${fmtDay(m.starts_at)} · ${fmtTime(m.starts_at)}<div class="muted" style="font-size:11.5px">${m.duration_min} min</div></td><td><b>${esc(m.title)}</b>${m.agenda.length ? `<div class="muted" style="font-size:12px">${esc(m.agenda.join(" · "))}</div>` : ""}</td><td><span class="avs">${m.attendees.map((a) => `<b style="background:${colorFor(a.handle)}" title="${esc(a.name)}">${esc(initials(a.name))}</b>`).join("")}</span></td><td>${esc(m.project ?? "")}</td><td><button class="btn sm" data-mdone="${m.id}">Done</button> <button class="btn sm danger" data-mcancel="${m.id}">Cancel</button></td></tr>`).join("") || '<tr><td class="muted">Nothing in the next two weeks.</td></tr>'}
      </tbody></table></div>`;
    $$("[data-mdone]").forEach((b) => (b.onclick = async () => (await act(() => call("meeting_update", { id: b.dataset.mdone, status: "done" }), "Marked done")) && views.meetings()));
    $$("[data-mcancel]").forEach((b) => (b.onclick = async () => (await act(() => call("meeting_update", { id: b.dataset.mcancel, status: "canceled" }), "Canceled")) && views.meetings()));
    $("#mt-new").onclick = () => {
      const body = modal(`<h2 class="h1" style="font-size:30px;margin-bottom:12px">Schedule a meeting</h2><form id="mf" class="grid">
        <label class="lbl">Title<input class="field" name="title" required value="Design Review"></label>
        <div class="grid" style="grid-template-columns:2fr 1fr"><label class="lbl">When (UTC)<input class="field" name="at" required placeholder="tomorrow 14:00"></label><label class="lbl">Minutes<input class="field" name="dur" type="number" value="30"></label></div>
        <label class="lbl">People</label><div class="row">${state.members.map((m) => `<label class="pill" style="cursor:pointer"><input type="checkbox" name="att" value="${esc(m.handle)}"> ${esc(m.name)}</label>`).join("")}</div>
        <div class="row" style="justify-content:flex-end"><button class="btn" type="button" data-close>Cancel</button><button class="btn green">Schedule</button></div></form>`);
      $("#mf", body).onsubmit = async (e) => {
        e.preventDefault();
        const f = new FormData(e.target);
        const r = await act(() => call("meeting_schedule", { title: f.get("title"), at: f.get("at"), duration_min: Number(f.get("dur")) || 30, attendees: f.getAll("att") }), "Scheduled");
        if (r) {
          closeModal();
          views.meetings();
        }
      };
    };
  };

  // ───────────── approvals ─────────────
  views.approvals = async () => {
    const all = await api("/approvals");
    const pending = all.filter((a) => a.status === "pending");
    view.innerHTML = `
      <div class="head-row"><div class="left"><span class="eyebrow"><i></i>HUMAN IN THE LOOP</span><h1 class="h1">Agents ask, <em>you decide</em>.</h1></div></div>
      ${pending.map((a) => `<div class="card" style="margin-bottom:12px;border-color:#5a4a12;background:#1a160d"><div class="row" style="justify-content:space-between"><div><span class="pill yellow">${esc(a.action)}</span> <b style="font-size:15px">${esc(a.summary)}</b><div class="muted" style="font-size:12.5px;margin-top:4px">${esc(a.requested_by_name ?? "agent")} · ${ago(a.created_at)} · expires ${fmtDay(a.expires_at)}</div>${a.payload && Object.keys(a.payload).length ? `<pre class="md" style="margin:10px 0 0;max-height:160px">${esc(JSON.stringify(a.payload, null, 2))}</pre>` : ""}</div>
        <div class="row"><button class="btn danger" data-rej="${a.id}">Reject</button><button class="btn green" data-apr="${a.id}">Approve</button></div></div></div>`).join("") || '<div class="empty">No pending approvals. Agents will show up here when they need you.</div>'}
      <h3 class="h2" style="margin:26px 0 10px">History</h3>
      <div class="card" style="padding:0;overflow:hidden"><table><tbody>${all.filter((a) => a.status !== "pending").map((a) => `<tr><td class="muted" style="width:120px">${fmtDay(a.created_at)}</td><td>${esc(a.summary)}</td><td>${esc(a.requested_by_name ?? "")}</td><td><span class="pill ${a.status === "executed" || a.status === "approved" ? "green" : a.status === "rejected" || a.status === "failed" ? "red" : ""}">${a.status}</span></td><td class="muted" style="font-size:12px">${esc(a.reason ?? a.result?.error ?? "")}</td></tr>`).join("") || '<tr><td class="muted">Nothing yet.</td></tr>'}</tbody></table></div>`;
    $$("[data-apr]").forEach((b) => (b.onclick = async () => (await act(() => api(`/approvals/${b.dataset.apr}/decide`, { body: { approve: true } }), (r) => `Approved · ${r.status}`)) && views.approvals()));
    $$("[data-rej]").forEach((b) => (b.onclick = async () => {
      const reason = prompt("Reason (the agent sees this)") ?? "";
      (await act(() => api(`/approvals/${b.dataset.rej}/decide`, { body: { approve: false, reason } }), "Rejected")) && views.approvals();
    }));
  };

  // ───────────── activity ─────────────
  views.activity = async () => {
    const feed = await call("activity_feed", { limit: 120 });
    view.innerHTML = `
      <div class="head-row"><div class="left"><span class="eyebrow"><i></i>AUDIT TRAIL · LIVE</span><h1 class="h1">Every action, <em>on the record</em>.</h1></div>
        <div class="row"><select class="field" id="af-kind" style="width:auto"><option value="">Everyone</option><option value="agent">Agents</option><option value="human">People</option><option value="automation">Automations</option></select></div></div>
      <div class="card" style="padding:0;overflow:hidden" id="feed">${feed.map(feedItem).join("") || '<div class="empty">No activity yet.</div>'}</div>`;
    $("#af-kind").onchange = (e) => $$(".feed-item").forEach((r) => (r.hidden = !!e.target.value && r.dataset.kind !== e.target.value));
    bindUndo();
  };
  const feedItem = (f, fresh) => `<div class="feed-item ${fresh ? "fresh" : ""}" data-kind="${esc(f.kind)}"><time>${fmtTime(f.at)}<br>${fmtDay(f.at)}</time>
    <div><span class="pill who-k kind-${esc(f.kind)}">${esc(f.actor)}</span> <span class="mono" style="font-size:12px">${esc(f.tool)}</span> <span class="muted" style="font-size:11.5px">via ${esc(f.via)} · ${f.ms ?? 0}ms</span><div class="${f.outcome !== "ok" ? "out-" + f.outcome : ""}">${esc(f.outcome !== "ok" ? `${f.outcome}: ${f.error}` : f.summary ?? "")}${f.undone ? ' <span class="pill">undone</span>' : ""}</div></div>
    <div>${f.undoable ? `<button class="btn sm" data-undo="${f.id}">Undo</button>` : ""}</div></div>`;
  function bindUndo() {
    $$("[data-undo]").forEach((b) => (b.onclick = async () => (await act(() => api("/undo/" + b.dataset.undo, { body: {} }), (r) => `Undid ${r.tool}`)) && refresh()));
  }

  // ───────────── connect ─────────────
  views.connect = async () => {
    const tokens = await api("/tokens");
    const origin = location.origin;
    view.innerHTML = `
      <div class="head-row"><div class="left"><span class="eyebrow"><i></i>CONNECT AN AGENT</span><h1 class="h1">Plug in <em>any MCP client</em>.</h1></div></div>
      <div class="grid" style="grid-template-columns:1fr 1.3fr">
        <div class="card"><h3>New token</h3><form id="tk" class="grid">
          <label class="lbl">Shows up as<input class="field" name="name" value="Claude Code" required></label>
          <label class="lbl">Scopes</label><div class="row"><label class="pill"><input type="checkbox" name="s" value="read" checked> read</label><label class="pill"><input type="checkbox" name="s" value="write" checked> write</label><label class="pill"><input type="checkbox" name="s" value="admin"> admin</label></div>
          <label class="lbl">Limit to projects (optional)</label><div class="row">${state.projects.map((p) => `<label class="pill"><input type="checkbox" name="p" value="${esc(p.key)}"> ${esc(p.key)}</label>`).join("")}</div>
          <label class="lbl">Calls per minute<input class="field" name="rate" type="number" value="240"></label>
          <button class="btn green">Create token</button></form><div id="tk-out" style="margin-top:14px"></div></div>
        <div class="card"><h3>Tokens</h3><table><thead><tr><th>Name</th><th>Scopes</th><th>Last used</th><th></th></tr></thead><tbody>
          ${tokens.map((t) => `<tr><td><b>${esc(t.name)}</b><div class="muted mono" style="font-size:11px">${esc(t.prefix)}…</div></td><td>${t.scopes.map((s) => `<span class="pill">${s}</span>`).join(" ")}${t.projects ? ' <span class="pill yellow">scoped</span>' : ""}</td><td class="muted">${t.revoked_at ? '<span class="pill red">revoked</span>' : t.last_used_at ? ago(t.last_used_at) : "never"}</td><td>${t.revoked_at ? "" : `<button class="btn sm danger" data-revoke="${t.id}">Revoke</button>`}</td></tr>`).join("") || '<tr><td class="muted">No tokens yet.</td></tr>'}
        </tbody></table>
        <p class="muted" style="font-size:12.5px;margin-top:14px">Or from a terminal: <code>npx kavalo-mcp connect --name "Cursor"</code></p></div>
      </div>`;
    $$("[data-revoke]").forEach((b) => (b.onclick = async () => confirm("Revoke this token? Agents using it stop working immediately.") && (await act(() => api("/tokens/" + b.dataset.revoke, { method: "DELETE" }), "Revoked")) && views.connect()));
    $("#tk").onsubmit = async (e) => {
      e.preventDefault();
      const f = new FormData(e.target);
      const r = await act(() => api("/tokens", { body: { name: f.get("name"), scopes: f.getAll("s"), projects: f.getAll("p"), rate_per_min: Number(f.get("rate")) } }));
      if (!r) return;
      const url = `${origin}/mcp`;
      const snip = (title, text) => `<h4 style="margin:14px 0 6px;font-size:13px">${title}</h4><div class="code"><pre>${esc(text)}</pre><button class="btn sm lime" data-copy="${esc(text)}">Copy</button></div>`;
      $("#tk-out").innerHTML = `<div class="token-box">${esc(r.token)}</div><p class="muted" style="font-size:12px">Shown once. Agent appears as ${esc(r.member)}.</p>
        ${snip("Claude Code", `claude mcp add --transport http kavalo ${url} --header "Authorization: Bearer ${r.token}"`)}
        ${snip("Cursor · ~/.cursor/mcp.json", JSON.stringify({ mcpServers: { kavalo: { url, headers: { Authorization: `Bearer ${r.token}` } } } }, null, 2))}
        ${snip("VS Code · .vscode/mcp.json", JSON.stringify({ servers: { kavalo: { type: "http", url, headers: { Authorization: `Bearer ${r.token}` } } } }, null, 2))}
        ${snip("Claude Desktop", JSON.stringify({ mcpServers: { kavalo: { command: "npx", args: ["-y", "mcp-remote", url, "--header", `Authorization: Bearer ${r.token}`] } } }, null, 2))}`;
      $$("[data-copy]").forEach((b) => (b.onclick = () => navigator.clipboard.writeText(b.dataset.copy).then(() => toast("Copied", "ok"))));
    };
  };

  // ───────────── settings ─────────────
  const settingsBase = async () => {
    const [policy, autos, hooks] = await Promise.all([api("/policy"), call("automation_list"), call("webhook_list")]);
    const sw = (k, label, hint) => `<div class="set-row"><div><b>${label}</b><div class="muted" style="font-size:12.5px">${hint}</div></div><label class="switch"><input type="checkbox" data-pol="${k}" ${policy[k] ? "checked" : ""}><span></span></label></div>`;
    view.innerHTML = `
      <div class="head-row"><div class="left"><span class="eyebrow"><i></i>SETTINGS</span><h1 class="h1">Rules of the <em>workspace</em>.</h1></div></div>
      <div class="grid" style="grid-template-columns:1fr 1fr">
        <div class="card"><h3>Approval policy · agents must ask before…</h3>
          ${sw("task_delete", "Deleting tasks", "task_delete waits for you")}
          ${sw("sprint_close", "Closing sprints", "sprint_close waits for you")}
          ${sw("project_archive", "Archiving projects", "project_archive waits for you")}
          ${sw("webhook_change", "Changing webhooks", "data leaving this computer")}
          <div class="set-row"><div><b>Bulk edits over</b><div class="muted" style="font-size:12.5px">tasks (0 = never ask)</div></div><input class="field" type="number" id="pol-bulk" value="${policy.bulk_threshold}" style="width:90px"></div>
          <div class="set-row"><div><b>Requests expire after</b><div class="muted" style="font-size:12.5px">hours</div></div><input class="field" type="number" id="pol-exp" value="${policy.expire_hours}" style="width:90px"></div>
        </div>
        <div class="card"><h3>Automations</h3>
          ${autos.map((a) => `<div class="set-row"><div><b>${esc(a.name)}</b><div class="muted mono" style="font-size:11.5px">when ${esc(a.trigger.event)}${a.trigger.to ? " → " + esc(a.trigger.to) : ""} · ${esc(a.action.type)} ${esc(a.action.value ?? "")} · ran ${a.runs}×</div></div><label class="switch"><input type="checkbox" data-auto="${a.id}" ${a.active ? "checked" : ""}><span></span></label></div>`).join("") || '<div class="muted">None yet.</div>'}
          <form id="au" class="grid" style="margin-top:12px;grid-template-columns:1fr 1fr">
            <input class="field" name="name" placeholder="Name" required>
            <select class="field" name="event"><option>task.moved</option><option>task.created</option><option>task.updated</option><option>comment.added</option></select>
            <input class="field" name="to" placeholder="when status is… (optional)">
            <select class="field" name="type"><option>add_label</option><option>remove_label</option><option>assign</option><option>set_priority</option><option>move_to</option><option>comment</option><option>notify</option></select>
            <input class="field" name="value" placeholder="value (label, @handle, status, text…)">
            <button class="btn lime">Add automation</button></form></div>
        <div class="card"><h3>Webhooks</h3>
          ${hooks.map((h) => `<div class="set-row"><div><b class="mono" style="font-size:12.5px">${esc(h.url)}</b><div class="muted" style="font-size:12px">${esc(h.events.join(", "))} · ${h.recent_deliveries[0] ? (h.recent_deliveries[0].ok ? "last delivery ok" : "last delivery failed: " + esc(h.recent_deliveries[0].error)) : "no deliveries yet"}</div></div><div class="row"><button class="btn sm" data-ping="${h.id}">Ping</button><button class="btn sm danger" data-unhook="${h.id}">Remove</button></div></div>`).join("") || '<div class="muted">No webhooks.</div>'}
          <form id="wh" class="row" style="margin-top:12px"><input class="field" name="url" placeholder="https://example.com/hooks/kavalo" style="flex:2" required><input class="field" name="events" placeholder="task.*, sprint.closed" style="flex:1"><button class="btn lime">Add</button></form></div>
        <div class="card"><h3>Data</h3>
          <div class="set-row"><div><b>Export workspace</b><div class="muted" style="font-size:12.5px">Everything as one JSON file</div></div><a class="btn" href="/api/v1/export">Download</a></div>
          <div class="set-row"><div><b>Import</b><div class="muted" style="font-size:12.5px">Merge a Kavalo export into this workspace</div></div><label class="btn">Choose file<input type="file" id="imp" accept="application/json" hidden></label></div>
          <div class="set-row"><div><b>Demo workspace</b><div class="muted" style="font-size:12.5px">Maya Lin's team, four projects, history (only into an empty workspace)</div></div><button class="btn" id="demo">Load demo</button></div>
          <div class="set-row"><div><b>New project</b><div class="muted" style="font-size:12.5px">Optionally from a template</div></div><button class="btn lime" id="newproj">Create</button></div>
        </div>
      </div>`;
    $$("[data-pol]").forEach((c) => (c.onchange = () => act(() => api("/policy", { method: "PUT", body: { [c.dataset.pol]: c.checked } }), "Policy saved")));
    $("#pol-bulk").onchange = (e) => act(() => api("/policy", { method: "PUT", body: { bulk_threshold: Number(e.target.value) } }), "Policy saved");
    $("#pol-exp").onchange = (e) => act(() => api("/policy", { method: "PUT", body: { expire_hours: Number(e.target.value) } }), "Policy saved");
    $$("[data-auto]").forEach((c) => (c.onchange = () => act(() => call("automation_toggle", { id: c.dataset.auto, active: c.checked }), c.checked ? "Enabled" : "Paused")));
    $("#au").onsubmit = async (e) => {
      e.preventDefault();
      const f = new FormData(e.target);
      const r = await act(() => call("automation_create", { name: f.get("name"), trigger: { event: f.get("event"), to: f.get("to") || undefined }, action: { type: f.get("type"), value: f.get("value") || undefined } }), "Automation added");
      if (r) views.settings();
    };
    $("#wh").onsubmit = async (e) => {
      e.preventDefault();
      const f = new FormData(e.target);
      const events = String(f.get("events") || "").split(",").map((s) => s.trim()).filter(Boolean);
      const r = await act(() => call("webhook_create", { url: f.get("url"), events: events.length ? events : undefined }));
      if (r) {
        modal(`<h2 class="h1" style="font-size:30px">Webhook added</h2><p>Signing secret (shown once):</p><div class="token-box">${esc(r.secret)}</div><p class="muted" style="font-size:12.5px">${esc(r.verify)}</p>`);
        views.settings();
      }
    };
    $$("[data-ping]").forEach((b) => (b.onclick = async () => {
      const r = await act(() => call("webhook_test", { id: b.dataset.ping }));
      if (r) toast(r.ok ? `Ping delivered (HTTP ${r.status_code})` : `Ping failed: ${r.error}`, r.ok ? "ok" : "err");
      views.settings();
    }));
    $$("[data-unhook]").forEach((b) => (b.onclick = async () => confirm("Remove webhook?") && (await act(() => call("webhook_delete", { id: b.dataset.unhook }), "Removed")) && views.settings()));
    $("#imp").onchange = async (e) => {
      const file = e.target.files[0];
      if (!file) return;
      const data = JSON.parse(await file.text());
      await act(() => api("/import", { body: { data, mode: "merge" } }), "Imported");
      await loadBasics();
    };
    $("#demo").onclick = async () => {
      const r = await act(() => api("/demo", { body: {} }));
      if (r) toast(r.tasks ? `Loaded ${r.tasks} demo tasks` : "Workspace already has projects; demo skipped", r.tasks ? "ok" : "");
      await loadBasics();
    };
    $("#newproj").onclick = () => {
      const body = modal(`<h2 class="h1" style="font-size:30px;margin-bottom:12px">New project</h2><form id="np" class="grid">
        <div class="grid" style="grid-template-columns:1fr 2fr"><label class="lbl">Key<input class="field" name="key" placeholder="MOB" required maxlength="10"></label><label class="lbl">Name<input class="field" name="name" required></label></div>
        <label class="lbl">Template<select class="field" name="template"><option value="">Empty</option><option>mobile-app</option><option>design-system</option><option>website</option><option>api</option></select></label>
        <div class="row" style="justify-content:flex-end"><button class="btn" type="button" data-close>Cancel</button><button class="btn green">Create</button></div></form>`);
      $("#np", body).onsubmit = async (e) => {
        e.preventDefault();
        const f = new FormData(e.target);
        const r = await act(() => call("project_create", { key: f.get("key"), name: f.get("name"), template: f.get("template") || undefined }), (r) => `Created ${r.key}`);
        if (r) {
          closeModal();
          await loadBasics();
          state.project = r.key;
          go("board");
        }
      };
    };
  };

  // ───────────── assistant (Claude, running on the server with the workspace tools) ─────────────
  const chat = { conversation: sessionStorage.getItem("cad.chat") || null, log: [], busy: false, info: null, abort: null };
  const md = (s) =>
    esc(s)
      .replace(/`([^`]+)`/g, "<code>$1</code>")
      .replace(/\*\*([^*]+)\*\*/g, "<b>$1</b>")
      .replace(/^#{1,3} (.+)$/gm, "<b>$1</b>")
      .replace(/^[-*] (.+)$/gm, "• $1")
      .replace(/\b([A-Z]{2,10}-\d{1,5})\b/g, '<a class="mono tlink" data-task="$1">$1</a>')
      .replace(/\n/g, "<br>");
  const SUGGESTIONS = ["What should the team focus on today?", "Summarize the active sprint for Mobile App", "Which tasks are blocked and why?", "Add a task: polish onboarding copy @hannah !high due:fri in:MOB", "Draft release notes for the Billing API", "Who is overloaded this sprint?"];

  function renderChat() {
    const box = $("#chat-log");
    if (!box) return;
    box.innerHTML = chat.log.length
      ? chat.log.map((m) => (m.role === "user" ? `<div class="msg me">${esc(m.text)}</div>` : `<div class="msg ai">${m.tools.map((t) => `<div class="toolrow ${t.ok === false ? "bad" : ""}"><span class="mono">${esc(t.name)}</span> <span class="muted">${t.summary ? "→ " + esc(t.summary) : "…"}</span>${t.pending ? ` <button class="btn sm" data-go="approvals">Review</button>` : ""}</div>`).join("")}${m.text ? `<div>${md(m.text)}</div>` : m.error ? "" : `<div class="muted typing">Thinking…</div>`}${m.error ? `<div class="out-error">${esc(m.error)}</div>` : ""}</div>`)).join("")
      : `<div class="chat-empty"><h2 class="h1" style="font-size:34px">How can I help, <em>${esc(state.members[0]?.name?.split(" ")[0] || "there")}</em>?</h2><p class="muted">I work in this workspace with the same tools your agents use. Risky changes wait for your approval.</p><div class="row" style="justify-content:center">${SUGGESTIONS.map((s) => `<button class="btn sm" data-suggest="${esc(s)}">${esc(s)}</button>`).join("")}</div></div>`;
    box.scrollTop = box.scrollHeight;
    $$("[data-suggest]", box).forEach((b) => (b.onclick = () => sendChat(b.dataset.suggest)));
    const send = $("#chat-send");
    if (send) {
      send.textContent = chat.busy ? "Stop" : "Send";
      send.classList.toggle("dark", chat.busy);
    }
  }

  async function sendChat(text) {
    text = String(text || "").trim();
    if (!text || chat.busy) return;
    if (state.view !== "assistant") await go("assistant");
    const reply = { role: "ai", text: "", tools: [], error: null };
    chat.log.push({ role: "user", text }, reply);
    chat.busy = true;
    chat.abort = new AbortController();
    renderChat();
    try {
      const res = await fetch("/api/v1/assistant/chat", {
        method: "POST",
        headers: { "content-type": "application/json", "x-kavalo-console": "1" },
        body: JSON.stringify({ message: text, conversation: chat.conversation }),
        signal: chat.abort.signal,
      });
      if (!res.ok) {
        const d = await res.json().catch(() => ({}));
        throw new Error((d.message || res.statusText) + (d.hint ? " — " + d.hint : ""));
      }
      const reader = res.body.getReader();
      const dec = new TextDecoder();
      let buf = "";
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buf += dec.decode(value, { stream: true });
        let nl;
        while ((nl = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          const ev = JSON.parse(line);
          if (ev.type === "text") reply.text += ev.text;
          else if (ev.type === "tool") reply.tools.push({ id: ev.id, name: ev.name });
          else if (ev.type === "tool_result") {
            const t = reply.tools.find((x) => x.id === ev.id);
            if (t) Object.assign(t, { ok: ev.ok, summary: ev.summary, pending: !!ev.pending_approval });
            if (ev.pending_approval) updateApprovalCount();
          } else if (ev.type === "error") reply.error = ev.message;
          else if (ev.type === "done") {
            chat.conversation = ev.conversation;
            sessionStorage.setItem("cad.chat", ev.conversation);
          }
          renderChat();
        }
      }
    } catch (e) {
      reply.error = e.name === "AbortError" ? "Stopped." : e.message;
    } finally {
      chat.busy = false;
      if (!reply.text && !reply.error && !reply.tools.length) reply.error = "No answer.";
      renderChat();
    }
  }

  views.assistant = async () => {
    chat.info ??= await api("/assistant").catch(() => ({ configured: false }));
    view.innerHTML = `
      <div class="head-row"><div class="left"><span class="eyebrow"><i></i>KAVALO AI · ${esc(chat.info.model || "")}</span><h1 class="h1">Ask, and it gets <em>done</em>.</h1></div>
        <div class="row"><button class="btn" id="chat-new">New chat</button></div></div>
      ${chat.info.configured ? "" : `<div class="alert"><span>The assistant needs a Claude API key on the server: set <code>ANTHROPIC_API_KEY</code> and restart.</span></div>`}
      <div class="chat card"><div id="chat-log" class="chat-log"></div>
        <form id="chat-form" class="chat-form"><textarea id="chat-input" class="field" rows="2" placeholder="Ask anything about your projects, or tell it what to change…"></textarea><button class="btn green" id="chat-send">Send</button></form></div>`;
    renderChat();
    const input = $("#chat-input");
    input.focus();
    input.onkeydown = (e) => {
      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        $("#chat-form").requestSubmit();
      }
    };
    $("#chat-form").onsubmit = (e) => {
      e.preventDefault();
      if (chat.busy) return chat.abort?.abort();
      const t = input.value;
      input.value = "";
      sendChat(t);
    };
    $("#chat-new").onclick = () => {
      if (chat.conversation) api("/assistant/reset", { body: { conversation: chat.conversation } }).catch(() => {});
      chat.conversation = null;
      chat.log = [];
      sessionStorage.removeItem("cad.chat");
      renderChat();
    };
  };

  // ───────────── navigation & live updates ─────────────
  async function go(name) {
    state.view = name;
    location.hash = name;
    $$("#nav a").forEach((a) => a.classList.toggle("on", a.dataset.view === name));
    $("#drawer").hidden = true;
    try {
      await views[name]();
    } catch (e) {
      view.innerHTML = `<div class="empty">${esc(e.message)}</div>`;
    }
  }
  let refreshTimer = null;
  function refresh() {
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(() => {
      if ($("#modal").hidden && state.view !== "assistant") views[state.view]().catch(() => {});
    }, 250);
  }
  $$("#nav a").forEach((a) => (a.onclick = () => go(a.dataset.view)));
  window.addEventListener("hashchange", () => {
    const v = location.hash.slice(1);
    if (views[v] && v !== state.view) go(v);
  });

  async function updateApprovalCount() {
    try {
      const n = (await api("/approvals?status=pending")).length;
      const b = $("#apr-count");
      b.hidden = !n;
      b.textContent = n;
    } catch {}
  }

  function connectEvents() {
    const es = new EventSource("/api/v1/events");
    es.addEventListener("hello", () => {
      $(".live").classList.add("on");
      $("#live-text").textContent = "Live";
    });
    es.addEventListener("kavalo", (m) => {
      const ev = JSON.parse(m.data);
      if (ev.type.startsWith("approval.")) {
        updateApprovalCount();
        if (ev.type === "approval.requested") toast(`${ev.data.by} asks: ${ev.data.summary}`);
      }
      if (ev.type === "audit" && ev.actor && ev.actor.kind !== "human") {
        if (ev.data.outcome === "ok" && ev.data.summary) toast(`${ev.actor.name}: ${ev.data.summary}`);
      }
      if (ev.type === "audit") {
        if (state.view === "activity") {
          call("activity_feed", { limit: 1 }).then((f) => {
            if (f[0] && !document.querySelector(`[data-undo="${f[0].id}"]`)) {
              $("#feed")?.insertAdjacentHTML("afterbegin", feedItem(f[0], true));
              bindUndo();
            }
          });
        } else if (ev.data.outcome === "ok" && !/^(task_search|task_get|board|workspace_overview|productivity_trend|assistant_brief|activity_feed|member_list|project_list|sprint_list|sprint_report|canvas_|meeting_list|view_|automation_list|webhook_list|risk_scan|standup_report|release_notes|team_load)/.test(ev.data.tool)) refresh();
      }
    });
    es.onerror = () => {
      $(".live").classList.remove("on");
      $("#live-text").textContent = "Reconnecting…";
    };
  }

  // ───────── account, team, AI usage (hosted mode) ─────────
  const short = (a) => (a ? a.slice(0, 6) + "…" + a.slice(-4) : "");
  views.settings = async () => {
    await settingsBase();
    const grid = view.querySelector(".grid") || view;
    const [session, acc] = await Promise.all([fetch("/api/v1/meta/session").then((r) => r.json()), api("/account").catch(() => null)]);
    const cards = [];
    if (acc && acc.address) {
      const ws = acc.workspaces.map((w) => `<div class="set-row"><div><b>${esc(w.label)}</b><div class="muted mono" style="font-size:11.5px">${w.role === "owner" ? "you own it" : "you can view and edit tasks"}</div></div>${w.current ? '<span class="pill green">Open</span>' : `<button class="btn sm" data-switch="${esc(w.ws)}">Switch</button>`}</div>`).join("");
      const team = acc.role === "owner"
        ? `<h3 style="margin-top:16px">Team · wallets that can open this workspace</h3>
          ${acc.members.map((m) => `<div class="set-row"><div><b class="mono" style="font-size:12.5px">${esc(short(m.address))}</b><div class="muted" style="font-size:12px">${m.has_account ? "has signed in" : "has not signed in yet"} · added ${esc(m.added_at.slice(0, 10))}</div></div><button class="btn sm danger" data-unshare="${esc(m.address)}">Remove</button></div>`).join("") || '<div class="muted" style="font-size:13px">Only you so far. Add a teammate by wallet address: they sign in with that wallet and find this workspace under “Switch”.</div>'}
          <form id="share" class="row" style="margin-top:10px"><input class="field mono" name="address" placeholder="0x… teammate wallet" style="flex:1" required pattern="0x[0-9a-fA-F]{40}"><button class="btn lime">Add</button></form>
          <p class="muted" style="font-size:12px;margin-top:6px">Teammates can work on tasks, sprints, canvas and meetings, approve agent requests and make their own agent tokens. Policy, import/export and team settings stay with you.</p>`
        : '<p class="muted" style="font-size:13px;margin-top:12px">You are a teammate in this workspace. Its owner manages policy, data and team access.</p>';
      cards.push(`<div class="card"><h3>Account · <span class="mono" style="font-size:13px">${esc(short(acc.address))}</span></h3>${ws}${team}</div>`);
      if (acc.invite) {
        const tweet = "https://x.com/intent/post?text=" + encodeURIComponent("My AI agents and I share one workspace on Kavalo. Free while in preview, sign in with a wallet:") + "&url=" + encodeURIComponent(acc.invite.link);
        cards.unshift(`<div class="invite" style="grid-column:1/-1"><h3>Invite people, climb the board</h3>
          <p class="muted" style="font-size:13px;margin:0">Share your link. An invite counts once the person you invited does something in their workspace.</p>
          <div class="row"><input id="inv-link" readonly value="${esc(acc.invite.link)}" aria-label="Your invite link"><button class="btn lime" id="inv-copy" type="button">Copy link</button><a class="btn" href="${esc(tweet)}" target="_blank" rel="noopener">Share on X</a><a class="btn" href="/board" target="_blank">Open the board ↗</a></div>
          <div class="nums"><div><b>${acc.invite.joined}</b><span>joined with your link</span></div><div><b>${acc.invite.active}</b><span>counted (active)</span></div><div><b>${acc.invite.rank ? "#" + acc.invite.rank : "–"}</b><span>your place on the board</span></div></div></div>`);
      }
      if (acc.own_workspace) {
        cards.push(`<div class="card danger-zone"><h3>Delete my account</h3><p class="muted" style="font-size:13px">Deletes your own workspace for good: projects, tasks, agent tokens and team access. Export it first if you want a copy. Workspaces others shared with you are not affected.</p><div class="row" style="margin-top:10px">${acc.role === "owner" ? '<a class="btn" href="/api/v1/export">Export first</a>' : ""}<button class="btn danger" id="del-acc">Delete account…</button></div></div>`);
      }
    }
    if (session.accounts && !session.account) {
      const u = await api("/admin/usage?days=7").catch(() => null);
      if (u && u.hosted) {
        const who = (r) => (r.address && r.address.startsWith("0x") ? short(r.address) : r.address);
        const rows = u.rows.slice(0, 12).map((r) => `<tr><td class="mono">${esc(who(r))}</td><td>${r.requests}</td><td>${(r.input / 1000).toFixed(0)}k / ${(r.output / 1000).toFixed(0)}k</td><td><b>$${r.today_usd.toFixed(2)}</b></td><td>$${r.usd.toFixed(2)}</td></tr>`).join("");
        const stat = (label, value) => `<div><div class="muted" style="font-size:12px">${label}</div><b style="font-size:26px">${value}</b></div>`;
        cards.push(`<div class="card" style="grid-column:1/-1"><h3>AI usage · server owner only</h3>
          <div class="row" style="gap:28px;margin:6px 0 12px;flex-wrap:wrap">${stat("Today (est.)", "$" + u.today_usd.toFixed(2))}${stat("Last 7 days", "$" + u.total_usd.toFixed(2))}${stat("Assistant calls", u.requests)}${stat("Wallet accounts", u.accounts)}</div>
          ${rows ? `<div class="table-wrap"><table class="usage-tbl"><tr><th>Account</th><th>Calls</th><th>Tokens in / out</th><th>Today</th><th>7 days</th></tr>${rows}</table></div>` : '<div class="muted">No assistant use yet.</div>'}
          <p class="muted" style="font-size:12px;margin-top:8px">Estimated from token counts at list prices. ${u.alert_usd ? `Daily alert at $${u.alert_usd}.` : "Set KAVALO_USAGE_ALERT_USD (and KAVALO_ALERT_WEBHOOK) on the server for a daily spend alert."} Backups run daily and keep 14 days.</p>
          <div class="row" style="margin-top:8px"><button class="btn" id="backup-now">Back up now</button></div></div>`);
      }
    }
    if (!cards.length) return;
    grid.insertAdjacentHTML("afterbegin", cards.join(""));
    const invCopy = $("#inv-copy");
    if (invCopy) invCopy.onclick = async () => {
      const input = $("#inv-link");
      let ok = false;
      try { await navigator.clipboard.writeText(input.value); ok = true; } catch { input.select(); try { ok = document.execCommand("copy"); } catch {} }
      invCopy.textContent = ok ? "Copied" : "Select and copy";
      setTimeout(() => (invCopy.textContent = "Copy link"), 1600);
    };
    $$("[data-switch]").forEach((b) => (b.onclick = async () => (await act(() => api("/account/switch", { body: { ws: b.dataset.switch } }))) && location.assign("/app")));
    $$("[data-unshare]").forEach((b) => (b.onclick = async () => confirm("Remove " + short(b.dataset.unshare) + " from this workspace?") && (await act(() => api("/account/members/" + b.dataset.unshare, { method: "DELETE" }), "Removed")) && views.settings()));
    const share = $("#share");
    if (share) {
      share.onsubmit = async (e) => {
        e.preventDefault();
        const address = String(new FormData(e.target).get("address")).trim();
        if (await act(() => api("/account/members", { body: { address } }), "Teammate added")) views.settings();
      };
    }
    const del = $("#del-acc");
    if (del) {
      del.onclick = () => {
        const body = modal(`<h2 class="h1" style="font-size:30px;margin-bottom:8px">Delete your account?</h2><p>This removes your workspace and everything in it. It cannot be undone.</p><p class="muted" style="font-size:13px">Type your wallet address to confirm:</p><form id="delf" class="grid"><input class="field mono" name="confirm" placeholder="${esc(acc.address)}" autocomplete="off" required><div class="row" style="justify-content:flex-end"><button class="btn" type="button" data-close>Cancel</button><button class="btn danger">Delete forever</button></div></form>`);
        $("#delf", body).onsubmit = async (e) => {
          e.preventDefault();
          const typed = String(new FormData(e.target).get("confirm")).trim();
          if (await act(() => api("/account", { method: "DELETE", body: { confirm: typed } }))) location.assign("/");
        };
      };
    }
    const bk = $("#backup-now");
    if (bk) bk.onclick = () => act(() => api("/admin/backup", { body: {} }), (r) => (r.files ? `Backed up ${r.files} databases` : "Backup done"));
  };

  // sidebar: switch between workspaces this wallet can open
  api("/account")
    .then((acc) => {
      if (!acc || !acc.workspaces || acc.workspaces.length < 2) return;
      const sel = document.createElement("select");
      sel.className = "field ws-switch";
      sel.setAttribute("aria-label", "Workspace");
      sel.innerHTML = acc.workspaces.map((w) => `<option value="${esc(w.ws)}" ${w.current ? "selected" : ""}>${esc(w.label)}</option>`).join("");
      sel.onchange = async () => (await act(() => api("/account/switch", { body: { ws: sel.value } }))) && location.assign("/app");
      $("#account").before(sel);
    })
    .catch(() => {});

  (async () => {
    $("#mcp-url").textContent = location.origin + "/mcp";
    fetch("/api/v1/meta/session").then((r) => r.json()).then((s) => {
      if (s.account) $("#account-who").textContent = s.account.slice(0, 6) + "…" + s.account.slice(-4);
      $("#account-who").title = s.account || "Workspace owner";
    }).catch(() => {});
    $("#sign-out").addEventListener("click", async () => {
      await fetch("/auth/logout", { method: "POST" }).catch(() => {});
      location.assign("/");
    });
    try {
      await loadBasics();
    } catch (e) {
      view.innerHTML = `<div class="empty">${esc(e.message)}</div>`;
      return;
    }
    connectEvents();
    updateApprovalCount();
    const start = location.hash.slice(1);
    go(views[start] ? start : "dashboard");
  })();
})();
