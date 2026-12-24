import type { Engine } from "./engine.js";
import { addDays, id, isoDate } from "./util.js";

/** Fills an empty workspace with the demo team from the Kavalo site (Maya Lin & co). */
export function seedDemo(engine: Engine): { tasks: number } {
  const db = engine.db;
  if ((db.raw.prepare("SELECT count(*) n FROM projects").get() as any).n > 0) return { tasks: 0 };
  let seed = 42;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648);
  const pick = <T>(a: T[]) => a[Math.floor(rnd() * a.length)];
  const now = engine.clock();
  const today = engine.today();
  const iso = (d: Date) => d.toISOString();

  return db.tx(() => {
    const owner = engine.owner();
    db.update("members", owner.id, { handle: "maya", name: "Maya Lin", title: "Product Lead", color: "#1f6f4a", capacity: 12, skills: ["product", "design"] });
    const people = [
      ["kenji", "Kenji Sato", "Founding Engineer", "#2f5bea", 14, ["frontend", "mobile"]],
      ["hannah", "Hannah Reed", "Design Lead", "#e8577e", 10, ["design", "research"]],
      ["nadia", "Nadia Gomez", "Backend Engineer", "#8a5cf6", 14, ["api", "infra"]],
      ["tom", "Tom Ellis", "Product Designer", "#f2b632", 10, ["design", "motion"]],
      ["elena", "Elena Park", "Full-stack Engineer", "#1f9d6b", 12, ["frontend", "api"]],
    ] as const;
    const mem: Record<string, string> = { maya: owner.id };
    for (const [handle, name, title, color, capacity, skills] of people) {
      const m = { id: id("mem"), handle, name, kind: "human", role: "member", title, color, capacity, skills: [...skills], created_at: iso(addDays(now, -330)) };
      db.insert("members", m);
      mem[handle] = m.id;
    }
    const projects = [
      ["MOB", "Mobile App v3", "The iOS and Android rebuild.", "#2f5bea"],
      ["DS", "Design System", "Tokens, components and docs shared by every surface.", "#f2b632"],
      ["WEB", "Website Redesign", "Marketing site and pricing.", "#1f6f4a"],
      ["API", "Billing API", "Plans, invoices and webhooks.", "#8a5cf6"],
    ];
    const pid: Record<string, string> = {};
    const next: Record<string, number> = {};
    for (const [key, name, description, color] of projects) {
      pid[key] = id("prj");
      next[key] = 1;
      db.insert("projects", { id: pid[key], key, name, description, color, status: "active", next_number: 1, created_at: iso(addDays(now, -330)) });
    }
    const titles: Record<string, string[]> = {
      MOB: ["Onboarding carousel", "Biometric sign-in", "Offline task cache", "Push notification settings", "Dark mode polish", "Fix crash on rotate", "Sync conflict banner", "Widget for today view", "Improve list scroll perf", "Deep links to tasks", "Share sheet extension", "Fix keyboard overlap on login", "Haptics on complete", "Settings redesign", "Crash reporting setup"],
      DS: ["Button states", "Input validation states", "Color tokens v2", "Type scale", "Card header component", "Grid primitives", "Toast component", "Docs search", "Improve focus rings", "Icon set refresh", "Modal a11y audit", "Fix token build on CI", "Motion guidelines", "Tabs component", "Avatar stack"],
      WEB: ["Homepage hero", "Pricing page", "Customer stories", "SEO metadata", "Fix broken anchor links", "Docs navigation", "Changelog page", "Improve LCP on home", "Signup flow", "Analytics events", "Footer refresh", "Status page link", "Cookie banner", "Blog templates", "OG images"],
      API: ["Invoice endpoint", "Plan upgrades", "Webhook signatures", "Rate limiting", "Fix proration rounding", "Usage metering", "Refund flow", "OpenAPI spec", "Idempotency keys", "Improve error codes", "Dunning emails", "Tax calculation", "Ledger export", "Retry failed charges", "Audit log"],
    };
    const labelsFor = (key: string, title: string) => {
      const l = [key === "DS" ? "design" : key === "API" ? "api" : key === "WEB" ? "web" : "mobile"];
      if (/^fix/i.test(title)) l.push("bug");
      if (/^improve/i.test(title)) l.push("improvement");
      if (/setup|ci|build/i.test(title)) l.push("chore");
      return l;
    };
    const handles = Object.keys(mem);
    let count = 0;
    const addTask = (key: string, t: Record<string, any>) => {
      const n = next[key]++;
      db.insert("tasks", {
        id: `${key}-${n}`, project_id: pid[key], description: "", labels: [], position: n, created_by: owner.id, priority: "medium",
        ...t,
      });
      count++;
      return `${key}-${n}`;
    };

    // history: ~11 months of completed work, growing over time (the productivity trend)
    for (let m = 10; m >= 1; m--) {
      const perMonth = 14 + Math.round((10 - m) * 1.6 + rnd() * 6);
      for (let i = 0; i < perMonth; i++) {
        const key = pick(Object.keys(pid));
        const done = addDays(new Date(Date.UTC(today.getUTCFullYear(), today.getUTCMonth() - m, 1)), Math.floor(rnd() * 27));
        const created = addDays(done, -3 - Math.floor(rnd() * 10));
        const title = pick(titles[key]);
        addTask(key, {
          title, status: "done", priority: pick(["high", "medium", "medium", "low"]), assignee_id: mem[pick(handles)], estimate: pick([1, 2, 3, 3, 5, 8]),
          due_date: isoDate(addDays(done, Math.floor(rnd() * 6) - 1)), labels: labelsFor(key, title),
          created_at: iso(created), updated_at: iso(done), started_at: iso(addDays(done, -2)), completed_at: iso(done),
        });
      }
    }

    // sprints: one closed + one active + one planned per active project
    const sprintIds: Record<string, { closed: string; active: string; planned: string }> = {};
    for (const key of ["MOB", "DS", "WEB", "API"]) {
      const startActive = addDays(today, -6);
      const closed = id("spr"), active = id("spr"), planned = id("spr");
      db.insert("sprints", { id: closed, project_id: pid[key], name: "Sprint 11", goal: "Stabilize the release candidate", start_date: isoDate(addDays(startActive, -14)), end_date: isoDate(addDays(startActive, -1)), status: "closed", committed_points: 34, completed_points: 30 + Math.floor(rnd() * 4), created_at: iso(addDays(now, -30)) });
      db.insert("sprints", { id: active, project_id: pid[key], name: "Sprint 12", goal: key === "MOB" ? "Ship offline mode to beta" : key === "DS" ? "Every component has all states" : key === "WEB" ? "Launch the new pricing page" : "Webhooks GA", start_date: isoDate(startActive), end_date: isoDate(addDays(startActive, 13)), status: "active", committed_points: 0, completed_points: 0, created_at: iso(addDays(now, -7)) });
      db.insert("sprints", { id: planned, project_id: pid[key], name: "Sprint 13", goal: "", start_date: isoDate(addDays(startActive, 14)), end_date: isoDate(addDays(startActive, 27)), status: "planned", committed_points: 0, completed_points: 0, created_at: iso(addDays(now, -2)) });
      sprintIds[key] = { closed, active, planned };
    }

    // current work in the active sprints
    const progress: Record<string, number> = { WEB: 0.85, MOB: 0.62, DS: 0.5, API: 1 };
    for (const key of ["MOB", "DS", "WEB", "API"]) {
      const list = titles[key].slice(0, 9);
      let committed = 0;
      list.forEach((title, i) => {
        const frac = i / list.length;
        const status = frac < progress[key] ? "done" : pick(["todo", "in_progress", "in_progress", "review"]);
        const est = pick([1, 2, 3, 3, 5, 5, 8]);
        committed += est;
        const doneAt = addDays(today, -Math.floor(rnd() * 6));
        const updated = status === "review" && i % 3 === 0 ? addDays(now, -7) : addDays(now, -Math.floor(rnd() * 2));
        addTask(key, {
          title, status, priority: pick(["urgent", "high", "medium", "medium", "low"]), assignee_id: mem[pick(handles)], estimate: est,
          due_date: isoDate(addDays(today, Math.floor(rnd() * 14) - 3)), sprint_id: sprintIds[key].active, labels: labelsFor(key, title),
          created_at: iso(addDays(now, -9)), updated_at: iso(status === "done" ? doneAt : updated),
          started_at: status === "todo" ? null : iso(addDays(now, -5)), completed_at: status === "done" ? iso(doneAt) : null,
        });
      });
      db.update("sprints", sprintIds[key].active, { committed_points: committed });
    }
    // a blocked chain + backlog for planning
    const api = addTask("API", { title: "Partner webhook sandbox", status: "todo", priority: "high", assignee_id: mem.nadia, estimate: 5, labels: ["api"], sprint_id: sprintIds.API.planned, created_at: iso(now), updated_at: iso(now) });
    const mob = addTask("MOB", { title: "Billing screen in app", status: "blocked", priority: "high", assignee_id: mem.kenji, estimate: 5, labels: ["mobile"], sprint_id: sprintIds.MOB.active, due_date: isoDate(addDays(today, 2)), created_at: iso(now), updated_at: iso(now) });
    db.insert("task_deps", { id: id("dep"), task_id: mob, blocked_by: api });
    for (const [key, title, pr, est] of [
      ["MOB", "Tablet layout", "medium", 8], ["MOB", "App clip prototype", "low", null], ["DS", "Data table component", "high", 5],
      ["DS", "Date picker", "medium", 5], ["WEB", "Localization (ES, DE)", "medium", 8], ["WEB", "Enterprise page", "high", 3],
      ["API", "Usage alerts", "medium", 3], ["API", "Multi-currency", "low", 8],
    ] as const) {
      addTask(key, { title, status: "backlog", priority: pr, estimate: est, labels: labelsFor(key, title), created_at: iso(addDays(now, -4)), updated_at: iso(addDays(now, -4)) });
    }
    for (const key of Object.keys(next)) db.update("projects", pid[key], { next_number: next[key] });
    db.insert("checklist", { id: id("chk"), task_id: mob, text: "Plan picker", done: 1, position: 0 });
    db.insert("checklist", { id: id("chk"), task_id: mob, text: "Receipt view", done: 0, position: 1 });
    db.insert("comments", { id: id("cmt"), task_id: mob, author_id: mem.kenji, body: "Waiting on the sandbox from @nadia before I can test real payloads.", created_at: iso(addDays(now, -1)) });

    // meetings (the "Meeting Scheduler" card)
    const at = (d: number, h: number, mi = 0) => `${isoDate(addDays(today, d))}T${String(h).padStart(2, "0")}:${String(mi).padStart(2, "0")}:00.000Z`;
    db.insert("meetings", { id: id("mtg"), title: "Today's Review", starts_at: at(0, 10, 30), duration_min: 30, attendees: [owner.id, mem.hannah, mem.kenji], project_id: pid.DS, status: "scheduled", agenda: ["Card header states", "Toast motion"], notes: "", created_at: iso(now) });
    db.insert("meetings", { id: id("mtg"), title: "Design Review", starts_at: at(0, 14), duration_min: 45, attendees: [mem.hannah, mem.tom, owner.id], project_id: pid.DS, status: "scheduled", agenda: [], notes: "", created_at: iso(now) });
    db.insert("meetings", { id: id("mtg"), title: "Client Sync", starts_at: at(1, 16), duration_min: 30, attendees: [owner.id, mem.elena, mem.nadia], project_id: pid.WEB, status: "scheduled", agenda: [], notes: "", created_at: iso(now) });

    // canvas screens (the "Live Interface Canvas" card)
    db.insert("screens", {
      id: id("scr"), project_id: pid.DS, name: "Pricing Card", description: "Card header, primary CTA and a feature grid.", version: 3, updated_at: iso(now), created_at: iso(addDays(now, -10)), linked_tasks: [],
      components: [
        { id: "cmp_card", type: "card", name: "Card", props: { radius: 16 }, states: ["default", "hover"], children: [
          { id: "cmp_header", type: "heading", name: "Card Header", props: { text: "Pro" }, states: ["default"] },
          { id: "cmp_cta", type: "button", name: "Primary CTA", props: { label: "Start free", variant: "lime" }, states: ["default", "hover"] },
          { id: "cmp_grid", type: "grid", name: "Grid", props: { columns: 2 }, states: ["default"], children: [
            { id: "cmp_img", type: "image", name: "Feature art", props: {}, states: ["default"] },
            { id: "cmp_list", type: "list", name: "Features", props: {}, states: ["default"] },
          ] },
        ] },
      ],
    });
    db.insert("screens", {
      id: id("scr"), project_id: pid.MOB, name: "Sign in", description: "Email + biometric sign in.", version: 1, updated_at: iso(now), created_at: iso(now), linked_tasks: [],
      components: [
        { id: "cmp_form", type: "stack", name: "Form", props: {}, states: ["default"], children: [
          { id: "cmp_email", type: "input", name: "Email", props: { label: "Email" }, states: ["default", "focus", "error", "disabled"] },
          { id: "cmp_go", type: "button", name: "Continue", props: { label: "Continue" }, states: ["default", "hover", "disabled", "loading"] },
        ] },
      ],
    });

    // automations + saved views
    db.insert("automations", { id: id("aut"), name: "Review needs a reviewer", trigger: { event: "task.moved", to: "review" }, action: { type: "add_label", value: "needs-review" }, active: 1, runs: 0, created_at: iso(now) });
    db.insert("automations", { id: id("aut"), name: "Clear review label when done", trigger: { event: "task.moved", to: "done" }, action: { type: "remove_label", value: "needs-review" }, active: 1, runs: 0, created_at: iso(now) });
    db.insert("views", { id: id("viw"), name: "My open work", query: "assignee:me is:open sort:priority,due", created_at: iso(now) });
    db.insert("views", { id: id("viw"), name: "Fires", query: "is:open priority:>=high due:<3d sort:due", created_at: iso(now) });
    db.insert("views", { id: id("viw"), name: "Review queue", query: "status:review sort:updated", created_at: iso(now) });
    return { tasks: count };
  });
}
