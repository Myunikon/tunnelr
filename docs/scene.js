// Tunnelr hero: isometric paper route model, interactive Three.js.
// Vendor: three 0.188.0 (MIT), self-hosted in assets/vendor/three/.
// Loaded lazily by main.js only when the hero canvas is near the viewport.
// Reduced motion or no WebGL: renders one static frame, no animation loop.

const PAPER = 0xf2eee4;
const INK = 0x171512;
const MUTED = 0x625c50;
const LINE = 0xcdc5b4;
const VERMILION = 0xb83a22;
const VERMILION_DARK = 0xe0684a;

export async function initScene(canvas, posterUrl) {
  const THREE = await import("./assets/vendor/three/three.module.min.js");

  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true, preserveDrawingBuffer: true });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));

  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera(38, 1, 0.1, 100);
  camera.position.set(7.5, 7.5, 7.5);
  camera.lookAt(0, 0, 0);

  // Lights: warm studio, matte look (paper model, not glossy plastic).
  const hemi = new THREE.HemisphereLight(0xfff6e8, 0x8a8272, 1.1);
  scene.add(hemi);
  const key = new THREE.DirectionalLight(0xffffff, 1.4);
  key.position.set(6, 10, 4);
  scene.add(key);
  const fill = new THREE.DirectionalLight(0xffe8d6, 0.4);
  fill.position.set(-6, 4, -6);
  scene.add(fill);

  const mats = {
    paper: new THREE.MeshStandardMaterial({ color: PAPER, roughness: 0.92, metalness: 0 }),
    paperDark: new THREE.MeshStandardMaterial({ color: 0xe8e2d2, roughness: 0.95, metalness: 0 }),
    ink: new THREE.MeshStandardMaterial({ color: INK, roughness: 0.85, metalness: 0 }),
    vermilion: new THREE.MeshStandardMaterial({ color: VERMILION, roughness: 0.7, metalness: 0 }),
    vermilionDark: new THREE.MeshStandardMaterial({ color: VERMILION_DARK, roughness: 0.7, metalness: 0 }),
    line: new THREE.MeshStandardMaterial({ color: LINE, roughness: 0.9, metalness: 0 }),
  };

  // ---- Contour plates: stacked paper terrain ----
  const plates = new THREE.Group();
  const plateSpecs = [
    { y: -0.9, w: 8.4, d: 6.4, c: 0xe6dfcd },
    { y: -0.55, w: 6.8, d: 5.2, c: 0xeee8d8 },
    { y: -0.2, w: 5.2, d: 4.0, c: 0xf2eee4 },
  ];
  for (const p of plateSpecs) {
    const g = new THREE.BoxGeometry(p.w, 0.18, p.d);
    const m = new THREE.MeshStandardMaterial({ color: p.c, roughness: 0.95, metalness: 0 });
    const mesh = new THREE.Mesh(g, m);
    mesh.position.set(0, p.y, 0);
    plates.add(mesh);
  }
  scene.add(plates);

  // Topo contour lines on top plate: thin torus-ish rings (flattened)
  for (let i = 0; i < 3; i++) {
    const r = 1.6 + i * 0.7;
    const ring = new THREE.Mesh(
      new THREE.TorusGeometry(r, 0.015, 8, 64),
      mats.line
    );
    ring.rotation.x = Math.PI / 2;
    ring.position.set(0, -0.1 + i * 0.001, 0);
    scene.add(ring);
  }

  // ---- Route nodes: OpenCode -> 9router -> gate -> globe ----
  const NODE_Y = 0.35;
  const nodePos = {
    opencode: new THREE.Vector3(-3.4, NODE_Y, 1.2),
    router: new THREE.Vector3(-1.1, NODE_Y, -0.6),
    gate: new THREE.Vector3(1.2, NODE_Y, 0.6),
    globe: new THREE.Vector3(3.6, NODE_Y + 0.4, -0.8),
  };

  function nodeBox(pos, w, h, d, mat) {
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), mat);
    mesh.position.copy(pos);
    scene.add(mesh);
    return mesh;
  }

  // OpenCode: tall slab
  nodeBox(nodePos.opencode, 1.0, 1.4, 0.7, mats.paperDark);
  nodeBox(nodePos.opencode.clone().setY(NODE_Y + 0.75), 1.0, 0.08, 0.7, mats.ink);

  // 9router: low wide block with ink band
  const router = nodeBox(nodePos.router, 1.5, 0.6, 1.0, mats.paper);
  nodeBox(nodePos.router.clone().setY(NODE_Y + 0.34), 1.5, 0.08, 1.0, mats.ink);

  // Gate: two pillars + lintel (tunnel entrance)
  const gate = new THREE.Group();
  const pillarG = new THREE.BoxGeometry(0.22, 1.1, 0.22);
  const p1 = new THREE.Mesh(pillarG, mats.ink);
  p1.position.set(-0.5, 0.55, 0);
  const p2 = new THREE.Mesh(pillarG, mats.ink);
  p2.position.set(0.5, 0.55, 0);
  const lintel = new THREE.Mesh(new THREE.BoxGeometry(1.35, 0.16, 0.3), mats.vermilion);
  lintel.position.set(0, 1.15, 0);
  gate.add(p1, p2, lintel);
  gate.position.copy(nodePos.gate);
  scene.add(gate);

  // Globe: internet, wireframe sphere on a pedestal
  const globeGroup = new THREE.Group();
  const globe = new THREE.Mesh(
    new THREE.SphereGeometry(0.55, 20, 14),
    new THREE.MeshStandardMaterial({ color: PAPER, roughness: 0.9 })
  );
  const globeWire = new THREE.Mesh(
    new THREE.SphereGeometry(0.57, 20, 14),
    new THREE.MeshBasicMaterial({ color: INK, wireframe: true, transparent: true, opacity: 0.55 })
  );
  globeGroup.add(globe, globeWire);
  globeGroup.position.copy(nodePos.globe);
  scene.add(globeGroup);

  // ---- Route ribbons: WARP solid, Tor dashed ----
  function ribbon(from, to, y, mat, dashed) {
    const dir = new THREE.Vector3().subVectors(to, from);
    const len = dir.length();
    const geo = new THREE.BoxGeometry(len, 0.09, 0.09);
    const mesh = new THREE.Mesh(geo, mat);
    mesh.position.copy(from).add(to).multiplyScalar(0.5);
    mesh.position.y = y;
    mesh.lookAt(to.clone().setY(y));
    scene.add(mesh);
    if (!dashed) return mesh;
    // For dashed feel: overlay small ink ticks along the ribbon
    const ticks = new THREE.Group();
    for (let i = 0.15; i < 0.95; i += 0.18) {
      const t = new THREE.Mesh(new THREE.BoxGeometry(0.14, 0.1, 0.1), mats.ink);
      t.position.copy(from).lerp(to, i).setY(y);
      ticks.add(t);
    }
    scene.add(ticks);
    return mesh;
  }

  // Shared trunk: OpenCode -> 9router -> gate
  const trunkMat = mats.vermilion;
  ribbon(nodePos.opencode, nodePos.router, NODE_Y, trunkMat, false);
  ribbon(nodePos.router, nodePos.gate, NODE_Y, trunkMat, false);

  // WARP path: gate -> globe (solid vermilion, raised)
  const warpMat = mats.vermilionDark.clone();
  const warpRibbon = ribbon(nodePos.gate, nodePos.globe, NODE_Y + 0.3, warpMat, false);
  // Tor path: gate -> globe (dashed ink, ground level, slight offset)
  const torMat = mats.ink.clone();
  const torTicks = new THREE.Group();
  for (let i = 0.1; i < 0.95; i += 0.2) {
    const t = new THREE.Mesh(new THREE.BoxGeometry(0.13, 0.09, 0.09), torMat);
    t.position.copy(nodePos.gate).lerp(nodePos.globe, i);
    t.lookAt(nodePos.globe.clone().setY(t.position.y));
    torTicks.add(t);
  }
  scene.add(torTicks);

  // Flow pulses: small spheres travelling along WARP path
  const pulseGroup = new THREE.Group();
  const pulses = [];
  for (let i = 0; i < 3; i++) {
    const p = new THREE.Mesh(new THREE.SphereGeometry(0.08, 8, 8), mats.vermilionDark);
    pulseGroup.add(p);
    pulses.push({ mesh: p, offset: i / 3 });
  }
  scene.add(pulseGroup);

  const warpA = nodePos.gate.clone().setY(NODE_Y + 0.3);
  const warpB = nodePos.globe.clone().setY(NODE_Y + 0.3);

  // Flow on trunk too
  const trunkA = nodePos.opencode.clone().setY(NODE_Y);
  const trunkB = nodePos.gate.clone().setY(NODE_Y);
  for (let i = 0; i < 2; i++) {
    const p = new THREE.Mesh(new THREE.SphereGeometry(0.07, 8, 8), mats.vermilion);
    pulseGroup.add(p);
    pulses.push({ mesh: p, offset: 0.25 + i * 0.5, a: trunkA, b: trunkB });
  }
  // Trunk pulses use explicit a/b; warp pulses default to warpA/warpB
  for (let i = 0; i < 3; i++) pulses[i].a = warpA, pulses[i].b = warpB;

  // ---- Highlight states (WARP / Tor buttons in DOM) ----
  function highlight(mode) {
    warpMat.color.set(mode === "warp" ? VERMILION_DARK : 0xb3a99a);
    torMat.color.set(mode === "tor" ? INK : 0xb3a99a);
    globeWire.material.color.set(mode === "tor" ? VERMILION : INK);
    if (reduced) renderer.render(scene, camera);
  }

  // ---- Render control ----
  let running = false;
  let visible = true;
  let raf = 0;
  let lastT = 0;

  function resize() {
    const w = canvas.clientWidth || 1;
    const h = canvas.clientHeight || 1;
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
  }

  const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  function frame(t) {
    if (!running) return;
    raf = requestAnimationFrame(frame);
    if (t - lastT < 33) return; // ~30fps cap
    lastT = t;
    const s = t / 1000;
    globeWire.rotation.y = s * 0.15;
    globeGroup.rotation.y = s * 0.1;
    for (const p of pulses) {
      const k = (s * 0.22 + p.offset) % 1;
      p.mesh.position.copy(p.a).lerp(p.b, k);
    }
    if (!reduced) {
      const orb = s * 0.05;
      const r = Math.hypot(camera.position.x, camera.position.z);
      if (!dragging) {
        const ang = Math.atan2(camera.position.z, camera.position.x) + orb * 0.02;
        camera.position.x = Math.cos(ang) * r;
        camera.position.z = Math.sin(ang) * r;
        camera.lookAt(0, 0, 0);
      }
    }
    renderer.render(scene, camera);
  }

  let dragging = false;
  let dragStart = { x: 0, ang: 0 };
  canvas.addEventListener("pointerdown", (e) => {
    dragging = true;
    dragStart = { x: e.clientX, ang: Math.atan2(camera.position.z, camera.position.x) };
    canvas.setPointerCapture(e.pointerId);
  });
  canvas.addEventListener("pointermove", (e) => {
    if (!dragging) return;
    const dx = e.clientX - dragStart.x;
    const r = Math.hypot(camera.position.x, camera.position.z);
    const ang = dragStart.ang - dx * 0.008;
    camera.position.x = Math.cos(ang) * r;
    camera.position.z = Math.sin(ang) * r;
    camera.lookAt(0, 0, 0);
  });
  const endDrag = () => (dragging = false);
  canvas.addEventListener("pointerup", endDrag);
  canvas.addEventListener("pointercancel", endDrag);

  resize();
  const ro = new ResizeObserver(resize);
  ro.observe(canvas);

  const io = new IntersectionObserver(
    (entries) => {
      visible = entries[0].isIntersecting;
      if (visible && running) raf = raf || requestAnimationFrame(frame);
      else cancelAnimationFrame(raf), (raf = 0);
    },
    { threshold: 0.05 }
  );
  io.observe(canvas);

  // Reduced motion: one static render, no loop, drag still allowed.
  if (reduced) {
    renderer.render(scene, camera);
    return { highlight, dispose: () => ro.disconnect() };
  }

  running = true;
  raf = requestAnimationFrame(frame);

  return {
    highlight,
    dispose() {
      running = false;
      cancelAnimationFrame(raf);
      ro.disconnect();
      io.disconnect();
      renderer.dispose();
      scene.traverse((o) => {
        if (o.geometry) o.geometry.dispose();
        if (o.material) o.material.dispose();
      });
    },
  };
}
