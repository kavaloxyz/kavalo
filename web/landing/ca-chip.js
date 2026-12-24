// Contract address chip for pages other than the homepage. Shows nothing until the server has an address.
(() => {
  fetch("/api/v1/meta/info", { cache: "no-store" }).then((r) => (r.ok ? r.json() : null)).then((info) => {
    const t = info && info.token;
    if (!t || !t.ca) return;
    const css = document.createElement("style");
    css.textContent = ".ca-chip{position:fixed;right:14px;bottom:14px;z-index:60;display:inline-flex;align-items:center;gap:8px;height:40px;padding:0 6px 0 12px;border-radius:40px;background:rgba(14,13,10,.94);border:1px solid rgba(242,177,11,.45);color:#f4eedc;font:500 13px/1 'IBM Plex Mono',ui-monospace,monospace;box-shadow:0 8px 30px rgba(0,0,0,.5);max-width:calc(100vw - 28px)}.ca-chip b{font:700 11px/1 Cinzel,serif;letter-spacing:.08em;color:#f2b10b}.ca-chip button,.ca-chip a{height:28px;padding:0 11px;border:0;border-radius:28px;font:600 12.5px/28px Outfit,system-ui,sans-serif;cursor:pointer;text-decoration:none}.ca-chip button{background:linear-gradient(180deg,#ffd45e,#f2b10b);color:#1b1404}.ca-chip a{background:#f4eedc;color:#14110a}";
    document.head.appendChild(css);
    const el = document.createElement("div");
    el.className = "ca-chip";
    const tag = document.createElement("b"); tag.textContent = t.chain ? String(t.chain).toUpperCase() : "CA";
    const code = document.createElement("span"); code.textContent = t.ca.length > 20 ? t.ca.slice(0, 6) + "…" + t.ca.slice(-4) : t.ca; code.title = t.ca;
    const btn = document.createElement("button"); btn.type = "button"; btn.textContent = "Copy"; btn.setAttribute("aria-label", "Copy contract address");
    btn.addEventListener("click", async () => {
      let ok = false;
      try { await navigator.clipboard.writeText(t.ca); ok = true; } catch {
        const ta = Object.assign(document.createElement("textarea"), { value: t.ca }); ta.style.cssText = "position:fixed;opacity:0";
        document.body.appendChild(ta); ta.select(); try { ok = document.execCommand("copy"); } catch {} ta.remove();
      }
      btn.textContent = ok ? "Copied" : "Hold to copy"; setTimeout(() => { btn.textContent = "Copy"; }, 1600);
    });
    el.append(tag, code, btn);
    if (t.buy && /^https:\/\//.test(t.buy)) { const a = document.createElement("a"); a.href = t.buy; a.target = "_blank"; a.rel = "noopener noreferrer"; a.textContent = "Buy ↗"; el.appendChild(a); }
    document.body.appendChild(el);
  }).catch(() => {});
})();
