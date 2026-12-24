// Kavalo — 3D layer: glass-and-gold chess pieces drifting in the page gutters,
// plus pointer tilt for the dashboards and cards. No build step; three.js is vendored.
import * as THREE from "./lib/three.module.min.js";

const reduce = matchMedia("(prefers-reduced-motion: reduce)").matches;
const small = matchMedia("(max-width: 1099.98px)");

/* ------------------------------------------------------------------ */
/* pointer tilt (plain CSS 3D, works without WebGL)                     */
/* ------------------------------------------------------------------ */
function tilt(el, max, base = 0) {
  let raf = 0;
  const set = (rx, ry) => { el.style.setProperty("--rx", rx.toFixed(2) + "deg"); el.style.setProperty("--ry", ry.toFixed(2) + "deg"); };
  set(base, 0);
  el.addEventListener("pointermove", (e) => {
    if (small.matches || e.pointerType === "touch") return;
    const r = el.getBoundingClientRect();
    const x = (e.clientX - r.left) / r.width - 0.5, y = (e.clientY - r.top) / r.height - 0.5;
    cancelAnimationFrame(raf);
    raf = requestAnimationFrame(() => set(base - y * max, x * max));
  });
  el.addEventListener("pointerleave", () => { cancelAnimationFrame(raf); set(base, 0); });
}
if (!reduce) {
  document.querySelectorAll(".hd").forEach((el) => { el.classList.add("tilt"); tilt(el, 7, 7); });
  document.querySelectorAll(".pd").forEach((el) => { el.classList.add("tilt"); tilt(el, 3.5, 2); });
  document.querySelectorAll(".folder, .sec-card, .quote-card").forEach((el) => { el.classList.add("tilt", "tilt-card"); tilt(el, 9); });
}

/* ------------------------------------------------------------------ */
/* WebGL scene                                                          */
/* ------------------------------------------------------------------ */
try { start(); } catch (err) { console.warn("3D layer off:", err); document.getElementById("bg3d")?.remove(); }

function start() {
  const canvas = document.getElementById("bg3d");
  if (!canvas) return;
  const renderer = new THREE.WebGLRenderer({ canvas, alpha: true, antialias: true, powerPreference: "high-performance" });
  renderer.setPixelRatio(Math.min(devicePixelRatio || 1, 1.75));
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.15;

  const scene = new THREE.Scene();
  const CAM_Z = 10, FOV = 35;
  const camera = new THREE.PerspectiveCamera(FOV, 1, 0.1, 60);
  camera.position.set(0, 0, CAM_Z);
  const VIEW_H = 2 * CAM_Z * Math.tan((FOV * Math.PI) / 360); // world units visible at z = 0

  // --- studio environment painted on canvases: black room, gold and white strip lights
  const face = (paint) => { const c = document.createElement("canvas"); c.width = c.height = 128; paint(c.getContext("2d")); return c; };
  const strip = (g, x, w, col) => { const gr = g.createLinearGradient(x - w, 0, x + w, 0); gr.addColorStop(0, "rgba(0,0,0,0)"); gr.addColorStop(0.5, col); gr.addColorStop(1, "rgba(0,0,0,0)"); g.fillStyle = gr; g.fillRect(x - w, 0, w * 2, 128); };
  const wall = (cols) => face((g) => { g.fillStyle = "#050403"; g.fillRect(0, 0, 128, 128); cols.forEach(([x, w, c]) => strip(g, x, w, c)); });
  const env = new THREE.CubeTexture([
    wall([[30, 14, "#ffd45e"], [92, 6, "#fff6dc"]]),
    wall([[40, 10, "#f2b10b"], [100, 16, "#ffb300"]]),
    face((g) => { const gr = g.createRadialGradient(64, 64, 4, 64, 64, 70); gr.addColorStop(0, "#fff3c9"); gr.addColorStop(0.35, "#f2b10b"); gr.addColorStop(1, "#050403"); g.fillStyle = gr; g.fillRect(0, 0, 128, 128); }),
    face((g) => { g.fillStyle = "#0a0805"; g.fillRect(0, 0, 128, 128); for (let i = 0; i < 4; i++) for (let j = 0; j < 4; j++) if ((i + j) % 2) { g.fillStyle = "#6b4a05"; g.fillRect(i * 32, j * 32, 32, 32); } }),
    wall([[64, 20, "#ffd45e"], [14, 5, "#ffffff"]]),
    wall([[24, 8, "#f2b10b"], [84, 12, "#b77c05"]]),
  ]);
  env.colorSpace = THREE.SRGBColorSpace;
  env.needsUpdate = true;
  scene.environment = env;

  const key = new THREE.DirectionalLight(0xffd9a0, 2.2); key.position.set(3, 5, 6); scene.add(key);
  scene.add(new THREE.AmbientLight(0x554422, 0.6));

  const glass = new THREE.MeshStandardMaterial({ color: 0x0b0906, metalness: 1, roughness: 0.07, envMapIntensity: 2.8 });
  const gold = new THREE.MeshStandardMaterial({ color: 0xf2b10b, metalness: 1, roughness: 0.2, envMapIntensity: 1.5 });

  // --- lathe profiles, [radius, height], height runs 0..~1
  const PROFILES = {
    pawn: [[0, 0], [0.3, 0], [0.31, 0.05], [0.25, 0.09], [0.19, 0.12], [0.21, 0.15], [0.12, 0.21], [0.085, 0.42], [0.15, 0.47], [0.16, 0.5], [0.09, 0.53], [0.13, 0.58], [0.165, 0.65], [0.165, 0.71], [0.12, 0.78], [0, 0.81]],
    rook: [[0, 0], [0.33, 0], [0.34, 0.05], [0.28, 0.1], [0.22, 0.14], [0.24, 0.17], [0.17, 0.24], [0.15, 0.6], [0.22, 0.66], [0.25, 0.7], [0.25, 0.9], [0.19, 0.9], [0.19, 0.8], [0, 0.8]],
    bishop: [[0, 0], [0.32, 0], [0.33, 0.05], [0.27, 0.09], [0.2, 0.13], [0.22, 0.16], [0.13, 0.24], [0.09, 0.52], [0.16, 0.57], [0.17, 0.6], [0.1, 0.63], [0.14, 0.7], [0.16, 0.78], [0.13, 0.88], [0.06, 0.96], [0.03, 0.985], [0.055, 1.01], [0.03, 1.04], [0, 1.05]],
    queen: [[0, 0], [0.34, 0], [0.35, 0.05], [0.29, 0.1], [0.21, 0.14], [0.23, 0.17], [0.14, 0.26], [0.1, 0.62], [0.18, 0.67], [0.19, 0.7], [0.12, 0.73], [0.14, 0.8], [0.22, 0.96], [0.19, 0.98], [0.12, 0.93], [0, 0.93]],
  };
  const GEO = {};
  for (const [name, pts] of Object.entries(PROFILES)) {
    const curve = new THREE.SplineCurve(pts.map(([r, y]) => new THREE.Vector2(r, y)));
    const smooth = curve.getPoints(90).map((p) => new THREE.Vector2(Math.max(0, p.x), p.y));
    GEO[name] = new THREE.LatheGeometry(smooth, 56);
  }
  const ball = new THREE.SphereGeometry(0.065, 20, 14);
  const ring = new THREE.TorusGeometry(0.2, 0.022, 10, 48);

  function makePiece(kind, mat) {
    const g = new THREE.Group();
    const body = new THREE.Mesh(GEO[kind], mat);
    body.position.y = -0.5; // spin around the middle
    g.add(body);
    const trim = mat === glass ? gold : glass;
    if (kind === "queen") { const b = new THREE.Mesh(ball, trim); b.position.y = 0.5; g.add(b); }
    const r = new THREE.Mesh(ring, trim); r.rotation.x = Math.PI / 2; r.position.y = kind === "rook" ? 0.15 : 0.02; r.scale.setScalar(kind === "pawn" ? 0.82 : 0.9); g.add(r);
    return g;
  }

  // --- layout: pieces sit in the side gutters down the whole page.
  // u = horizontal screen position (-1 left edge .. 1 right edge), p = position down the page in sections (0 = hero top)
  const PLAN = [
    ["queen", glass, -0.90, 0.80, 1.55, -1.5], ["pawn", gold, 0.91, 0.90, 1.0, -3.5],
    ["bishop", gold, 0.90, 1.30, 1.35, -1.0], ["rook", glass, -0.92, 1.62, 1.3, -2.5],
    ["pawn", glass, -0.86, 2.18, 1.0, 0.2], ["queen", gold, 0.92, 2.42, 1.5, -2.0],
    ["bishop", glass, -0.92, 3.02, 1.45, -1.2], ["pawn", gold, 0.88, 3.25, 0.95, 0.4],
    ["rook", gold, 0.92, 3.82, 1.25, -3.0], ["queen", glass, -0.91, 4.20, 1.5, -0.6],
    ["pawn", gold, -0.86, 4.78, 0.9, -3.2], ["bishop", glass, 0.91, 4.74, 1.4, -1.0],
    ["rook", glass, -0.93, 5.30, 1.2, -2.2], ["pawn", glass, 0.90, 5.36, 1.0, -0.4],
  ];
  const pieces = PLAN.map(([kind, mat, u, p, size, z], i) => {
    const g = makePiece(kind, mat);
    g.scale.setScalar(size);
    g.userData = { u, p, z, spin: (0.22 + (i % 5) * 0.05) * (i % 2 ? -1 : 1), phase: i * 1.7, lean: ((i % 3) - 1) * 0.22 };
    g.rotation.z = g.userData.lean;
    scene.add(g);
    return g;
  });

  // --- gold dust
  const DUST = 260, dpos = new Float32Array(DUST * 3), dseed = new Float32Array(DUST);
  const dust = new THREE.Points(
    new THREE.BufferGeometry().setAttribute("position", new THREE.BufferAttribute(dpos, 3)),
    new THREE.PointsMaterial({ color: 0xffd45e, size: 0.035, transparent: true, opacity: 0.75, blending: THREE.AdditiveBlending, depthWrite: false, sizeAttenuation: true })
  );
  for (let i = 0; i < DUST; i++) { dpos[i * 3] = (Math.random() - 0.5) * 22; dpos[i * 3 + 1] = (Math.random() - 0.5) * 9; dpos[i * 3 + 2] = -6 + Math.random() * 8; dseed[i] = Math.random(); }
  scene.add(dust);

  // --- sizing: one section is 90rem tall; keep pieces locked to the page's vertical rhythm
  let halfW = 1, secWorld = 1;
  function layout() {
    const w = innerWidth, h = innerHeight;
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
    halfW = (VIEW_H * camera.aspect) / 2;
    const hero = document.querySelector(".sec");
    secWorld = ((hero ? hero.offsetHeight : h) / h) * VIEW_H;
    const mobile = small.matches;
    pieces.forEach((g, i) => {
      const { u, p, z } = g.userData, depth = (CAM_Z - z) / CAM_Z;
      g.position.set(u * halfW * depth * (mobile ? 0.96 : 1), (VIEW_H / 2 - p * secWorld) * 1, z);
      g.userData.y0 = g.position.y;
      g.visible = !mobile || i % 2 === 0;
    });
  }
  layout();
  addEventListener("resize", layout);
  small.addEventListener("change", layout);

  // --- pointer + scroll
  const ptr = { x: 0, y: 0, tx: 0, ty: 0 };
  addEventListener("pointermove", (e) => { ptr.tx = e.clientX / innerWidth - 0.5; ptr.ty = e.clientY / innerHeight - 0.5; }, { passive: true });

  const clock = new THREE.Clock();
  let running = true;
  function frame() {
    if (!running) return;
    const t = clock.getElapsedTime();
    ptr.x += (ptr.tx - ptr.x) * 0.05; ptr.y += (ptr.ty - ptr.y) * 0.05;
    const camY = -(scrollY / innerHeight) * VIEW_H;
    camera.position.set(ptr.x * 0.7, camY - ptr.y * 0.4, CAM_Z);
    camera.lookAt(ptr.x * 0.25, camY, 0);
    for (const g of pieces) {
      const d = g.userData;
      // keep each piece near its section, but let deeper ones travel slower than the page (parallax)
      const depth = (CAM_Z - d.z) / CAM_Z;
      g.position.y = camY + (d.y0 - camY) * Math.pow(depth, 0.55) + Math.sin(t * 0.6 + d.phase) * 0.12;
      g.rotation.y = t * d.spin + d.phase;
      g.rotation.x = Math.sin(t * 0.4 + d.phase) * 0.12;
      g.rotation.z = d.lean + Math.cos(t * 0.33 + d.phase) * 0.08;
    }
    for (let i = 0; i < DUST; i++) {
      let y = dpos[i * 3 + 1] + 0.0016 + dseed[i] * 0.0022;
      if (y > 4.5) y = -4.5;
      dpos[i * 3 + 1] = y;
      dpos[i * 3] += Math.sin(t * 0.5 + dseed[i] * 40) * 0.0012;
    }
    dust.geometry.attributes.position.needsUpdate = true;
    dust.position.y = camY;
    renderer.render(scene, camera);
    if (!reduce) requestAnimationFrame(frame);
  }
  frame();
  if (reduce) addEventListener("scroll", () => requestAnimationFrame(frame), { passive: true });
  document.addEventListener("visibilitychange", () => {
    const on = !document.hidden;
    if (on && !running) { running = true; clock.getDelta(); frame(); } else running = on;
  });
  canvas.classList.add("on");
}
