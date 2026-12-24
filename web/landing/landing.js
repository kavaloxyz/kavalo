// Kavalo landing — small, dependency-free interactions
(() => {
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => [...r.querySelectorAll(s)];

  // ---- stacked bar charts (values in design px; 1rem = 10px) ----
  const SETS = {
    product: { top: [23, 18, 44, 26, 47, 23, 47, 32, 40, 23, 32], bottom: [52, 52, 52, 52, 52, 52, 52, 52, 52, 52, 52], hl: 6 },
    hero: { top: [16, 12, 34, 18, 36, 13, 36, 22, 34, 15, 22], bottom: [18, 18, 18, 18, 18, 18, 18, 18, 18, 18, 18], hl: 6 },
    vel: { top: [13, 12, 24, 13, 26, 12, 25], bottom: [17, 15, 10, 18, 10, 7, 14] },
    alt: { top: [30, 24, 20, 38, 30, 41, 28, 44, 36, 50, 46], bottom: [40, 46, 52, 44, 50, 40, 52, 44, 50, 48, 54], hl: 9 },
  };
  function renderBars(el, set) {
    el.innerHTML = set.top.map((t, i) =>
      `<span class="bar${i === set.hl ? " hl" : ""}"><i class="bt" style="height:${t / 10}rem"></i><i class="bb" style="height:${set.bottom[i] / 10}rem"></i></span>`
    ).join("");
  }
  $$("[data-bars]").forEach((el) => renderBars(el, SETS[el.dataset.bars]));

  // ---- step pills (03) ----
  const STEP_COPY = [
    ["Track sprints, review live designs, and automate updates.", "Today’s Review — 10:30 AM"],
    ["Review builds side by side with the specs they came from.", "Design QA — 2:00 PM"],
    ["Ship, then watch adoption and velocity move in real time.", "Release Sync — 4:30 PM"],
  ];
  $$(".step").forEach((b) => b.addEventListener("click", () => {
    $$(".step").forEach((x) => x.classList.toggle("on", x === b));
    const [sub, review] = STEP_COPY[+b.dataset.step];
    $("#pd-sub").textContent = sub;
    $("#pd-review").textContent = review;
  }));

  // ---- project tabs (03) ----
  const productBars = $('.chart [data-bars="product"]');
  $$(".pd-tab").forEach((t) => t.addEventListener("click", () => {
    $$(".pd-tab").forEach((x) => x.classList.toggle("on", x === t));
    const i = +t.dataset.tab;
    renderBars(productBars, i === 1 ? SETS.alt : SETS.product);
    const tip = $(".tip b");
    tip.textContent = ["92.7%", "88.1%", "95.4%"][i];
    productBars.animate([{ opacity: 0.3, transform: "translateY(0.6rem)" }, { opacity: 1, transform: "none" }], { duration: 380, easing: "ease-out" });
  }));

  // ---- counters ----
  const fmt = (v, dec) => v.toLocaleString("en-US", { minimumFractionDigits: dec, maximumFractionDigits: dec });
  function count(el) {
    const to = parseFloat(el.dataset.count), dec = +(el.dataset.dec || 0);
    const pre = el.dataset.prefix || "", suf = el.dataset.suffix || "";
    const t0 = performance.now(), dur = 1100;
    const step = (now) => {
      const p = Math.min(1, (now - t0) / dur), e = 1 - Math.pow(1 - p, 3);
      el.textContent = pre + fmt(to * e, dec) + suf;
      if (p < 1) requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  }
  const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;
  if (!reduce && "IntersectionObserver" in window) {
    const io = new IntersectionObserver((entries) => entries.forEach((en) => {
      if (!en.isIntersecting) return;
      io.unobserve(en.target);
      if (en.target.dataset.count) count(en.target); else en.target.classList.add("in");
    }), { threshold: 0.3 });
    $$("[data-count]").forEach((el) => io.observe(el));
    $$(".folder, .card, .tile, .sec-card, .quote-card").forEach((el) => { el.classList.add("reveal"); io.observe(el); });
  }

  // ---- nav background after scrolling ----
  const nav = $(".nav");
  const onScroll = () => nav.classList.toggle("scrolled", scrollY > 40);
  addEventListener("scroll", onScroll, { passive: true });
  onScroll();

  // ---- small screens: menu button + fit the hero dashboard mock ----
  const mq = matchMedia("(max-width: 1099.98px)");
  const pill = $(".nav-pill");
  if (pill) {
    pill.id = pill.id || "nav-menu";
    const btn = document.createElement("button");
    btn.className = "nav-toggle";
    btn.type = "button";
    btn.setAttribute("aria-label", "Menu");
    btn.setAttribute("aria-controls", pill.id);
    btn.setAttribute("aria-expanded", "false");
    btn.innerHTML = "<i></i><i></i><i></i>";
    nav.appendChild(btn);
    const setOpen = (o) => { nav.classList.toggle("open", o); btn.setAttribute("aria-expanded", String(o)); };
    btn.addEventListener("click", () => setOpen(!nav.classList.contains("open")));
    pill.addEventListener("click", (e) => { if (e.target.closest("a")) setOpen(false); });
    document.addEventListener("click", (e) => { if (!nav.contains(e.target)) setOpen(false); });
    mq.addEventListener("change", () => setOpen(false));
  }
  const hd = $(".hd");
  const fitHero = () => {
    if (!hd) return;
    if (!mq.matches) { hd.style.zoom = ""; return; }
    const ps = getComputedStyle(hd.parentElement);
    const avail = hd.parentElement.clientWidth - parseFloat(ps.paddingLeft) - parseFloat(ps.paddingRight);
    hd.style.zoom = String(Math.min(1, avail / 828));
  };
  addEventListener("resize", fitHero);
  fitHero();
})();

// footer status: ask the engine instead of claiming it
(() => {
  const el = document.getElementById("sys-status");
  if (!el) return;
  const set = (ok) => { el.classList.toggle("down", !ok); el.lastChild.textContent = ok ? "All systems operational" : "Status unavailable"; };
  fetch("/api/v1/meta/info", { cache: "no-store" }).then((r) => set(r.ok)).catch(() => set(false));
})();

// contract address bar: the server decides the address (KAVALO_TOKEN_CA), "coming soon" until then
(() => {
  const bar = document.getElementById("ca-bar");
  if (!bar) return;
  const addr = document.getElementById("ca-addr");
  const btn = document.getElementById("ca-copy");
  const label = document.getElementById("ca-copy-label");
  const chain = document.getElementById("ca-chain");
  let full = "";
  const fit = () => {
    if (!full) return;
    const w = window.innerWidth;
    addr.textContent = full.length > 20 && w < 640 ? (w < 400 ? full.slice(0, 6) + "…" + full.slice(-4) : full.slice(0, 8) + "…" + full.slice(-6)) : full;
  };
  fetch("/api/v1/meta/info", { cache: "no-store" })
    .then((r) => (r.ok ? r.json() : null))
    .then((info) => {
      const t = info && info.token;
      if (!t || !t.ca) return;
      full = t.ca;
      bar.dataset.state = "live";
      addr.title = full;
      if (t.chain) { chain.textContent = t.chain; chain.hidden = false; bar.classList.add("has-chain"); }
      btn.disabled = false;
      const buy = document.getElementById("ca-buy");
      if (buy && t.buy && /^https:\/\//.test(t.buy)) {
        buy.href = t.buy;
        let host = ""; try { host = new URL(t.buy).hostname.replace(/^www\./, ""); } catch {}
        const on = buy.querySelector(".ca-buy-on");
        if (on) on.textContent = "";
        buy.setAttribute("aria-label", "Buy the token" + (host ? " on " + host : "") + " (opens in a new tab)");
        buy.hidden = false;
      }
      fit();
    })
    .catch(() => {});
  window.addEventListener("resize", fit);
  const copyText = async (text) => {
    try { await navigator.clipboard.writeText(text); return true; } catch {}
    const ta = Object.assign(document.createElement("textarea"), { value: text });
    ta.style.cssText = "position:fixed;opacity:0";
    document.body.appendChild(ta); ta.select();
    let ok = false; try { ok = document.execCommand("copy"); } catch {}
    ta.remove(); return ok;
  };
  btn.addEventListener("click", async () => {
    if (!full) return;
    const ok = await copyText(full);
    label.textContent = ok ? "Copied" : "Select & copy";
    bar.classList.toggle("copied", ok);
    setTimeout(() => { label.textContent = "Copy"; bar.classList.remove("copied"); }, 1600);
  });
})();

// keep grid patterns on inner panels on the same lines as the page grid
(() => {
  const panels = document.querySelectorAll(".tray-front div");
  if (!panels.length) return;
  const sync = () => {
    const body = document.body.getBoundingClientRect();
    const size = getComputedStyle(document.body).backgroundSize;
    panels.forEach((el) => {
      const r = el.getBoundingClientRect();
      const x = r.left + el.clientLeft - body.left;
      const y = r.top + el.clientTop - body.top;
      el.style.backgroundSize = size;
      el.style.backgroundPosition = `${-x}px ${-y}px`;
    });
  };
  sync();
  addEventListener("resize", sync);
  addEventListener("load", sync);
  document.fonts?.ready.then(sync);
})();

// invite links: remember who invited this visitor until they sign in
(() => {
  try {
    const r = new URLSearchParams(location.search).get("ref");
    if (r && /^0x[0-9a-fA-F]{40}$/.test(r)) localStorage.setItem("kav_ref", r.toLowerCase());
  } catch {}
})();

// live pulse: real totals from the engine and the kind of thing that just happened (never its content)
(() => {
  const WHAT = { "task.created": "added a task", "task.moved": "moved a task", "task.done": "finished a task", "comment.added": "left a comment", "sprint.started": "started a sprint", "sprint.closed": "closed a sprint", "approval.requested": "asked for approval", "approval.decided": "answered an approval", "approval.executed": "ran an approved change" };
  const el = document.createElement("a");
  el.className = "pulse-pill"; el.href = "/board"; el.hidden = true;
  el.innerHTML = "<i></i><span></span><b>Board ↗</b>";
  document.body.appendChild(el);
  const text = el.querySelector("span");
  // on a phone the pill waits until the hero is scrolled past, so it never sits on the contract address or the buttons
  const tuck = () => el.classList.toggle("tucked", window.innerWidth < 1100 && window.scrollY < window.innerHeight * 0.7);
  window.addEventListener("scroll", tuck, { passive: true }); window.addEventListener("resize", tuck); tuck();
  const n = (v) => Number(v || 0).toLocaleString("en-US");
  const ago = (iso) => { const s = Math.max(1, Math.round((Date.now() - new Date(iso).getTime()) / 1000)); return s < 60 ? s + "s ago" : s < 3600 ? Math.round(s / 60) + "m ago" : Math.round(s / 3600) + "h ago"; };
  let p = null, turn = 0;
  const lines = () => {
    const out = [n(p.workspaces) + (p.workspaces === 1 ? " workspace" : " workspaces") + " live"];
    if (p.agent_calls) out.push(n(p.agent_calls) + " agent calls so far");
    if (p.tasks_done) out.push(n(p.tasks_done) + " tasks finished");
    (p.recent || []).slice(0, 4).forEach((r) => { if (Date.now() - new Date(r.at).getTime() < 6 * 3600e3 && WHAT[r.type]) out.push((r.by === "agent" ? "An agent " : "Someone ") + WHAT[r.type] + " · " + ago(r.at)); });
    return out;
  };
  const show = () => { if (!p) return; const l = lines(); text.textContent = l[turn++ % l.length]; };
  const load = () => fetch("/api/v1/meta/pulse", { cache: "no-store" }).then((r) => (r.ok ? r.json() : null)).then((j) => {
    if (!j || !j.hosted || !(j.workspaces > 0)) { el.hidden = true; return; }
    const first = !p; p = j; el.hidden = false; if (first) show();
  }).catch(() => {});
  load();
  setInterval(load, 20000);
  setInterval(show, 4200);
})();

// launch countdown: set from /studio, shown in the CA bar until the address is posted
(function () {
  var addr = document.getElementById("ca-addr"), bar = document.getElementById("ca-bar");
  if (!addr || !bar) return;
  fetch("/api/token", { cache: "no-store" }).then(function (r) { return r.ok ? r.json() : null; }).then(function (t) {
    if (!t || t.ca || !t.launchAt) return;
    var two = function (n) { return (n < 10 ? "0" : "") + n; };
    var tick = function () {
      if (bar.getAttribute("data-state") !== "soon") return clearInterval(timer);
      var s = Math.floor((t.launchAt - Date.now()) / 1000);
      if (s <= 0) { addr.textContent = "launching now"; return; }
      var d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
      addr.textContent = "launches in " + (d ? d + "d " : "") + h + ":" + two(m) + ":" + two(s % 60);
    };
    var timer = setInterval(tick, 1000); tick();
  }).catch(function () {});
})();
