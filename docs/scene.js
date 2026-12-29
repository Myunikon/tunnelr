// Tunnelr hero: isometric paper route model, interactive Three.js.
// Vendor: three 0.188.0 (MIT), self-hosted in assets/vendor/three/.
// Loaded lazily by main.js only when the hero canvas is near the viewport.
// Reduced motion or no WebGL: renders one static frame, no animation loop.
const PAPER = 0xf2eee4;
const PAPER_DARK = 0xe8e2d2;
const INK = 0x171512;
const MUTED = 0x625c50;
const VERMILION = 0xb83a22;
const ACCENT = 0xe0684a;

const VIEW_HEIGHT = 6.6;
const VIEW_TARGET = { x: 0.18, y: 0.3, z: 0.02 };
const CAMERA_AZIMUTH = 0.276;
const CAMERA_ELEVATION = Math.PI / 6;
const CAMERA_DISTANCE = 14;
const ORBIT_LIMIT = 0.55;

const PLATE_LOW = { w: 6.8, h: 0.28, d: 4.6, x: 0, z: 0 };
const PLATE_HIGH = { w: 4.4, h: 0.28, d: 3.0, x: -0.9, z: 0.35 };

const ROUTE_RADIUS = 0.035;
const HIGH_Y = PLATE_HIGH.h + ROUTE_RADIUS;
const LOW_Y = ROUTE_RADIUS;
const BEVEL = 0.02;
const GRAIN_SIZE = 256;
const GRAIN_STRENGTH = 40;
const RING_XZ = { x: 2.62, z: -0.65 };
const RING_MAJOR = 0.7;
const RING_TUBE = 0.07;

function bevelBox(THREE, w, h, d, bevel) {
  const b = Math.min(bevel, w / 2 - 0.001, h / 2 - 0.001, d / 2 - 0.001);
  const shape = new THREE.Shape();
  shape.moveTo(0, 0);
  shape.lineTo(w - b * 2, 0);
  shape.lineTo(w - b * 2, d - b * 2);
  shape.lineTo(0, d - b * 2);
  shape.closePath();
  const geometry = new THREE.ExtrudeGeometry(shape, {
    depth: h - b * 2,
    bevelEnabled: true,
    bevelThickness: b,
    bevelSize: b,
    bevelSegments: 1,
    curveSegments: 1,
    steps: 1,
  });
  geometry.rotateX(-Math.PI / 2);
  geometry.center();
  return geometry;
}

// Bake contact occlusion into vertex colors: bases sit darker than tops.
function paintGeometry(THREE, geometry, hex, aoFloor) {
  const base = new THREE.Color(hex);
  geometry.computeBoundingBox();
  const box = geometry.boundingBox;
  const span = Math.max(box.max.y - box.min.y, 1e-6);
  const position = geometry.attributes.position;
  const colors = new Float32Array(position.count * 3);
  for (let i = 0; i < position.count; i++) {
    const t = (position.getY(i) - box.min.y) / span;
    const shade = aoFloor + (1 - aoFloor) * Math.min(1, t * 1.7);
    colors[i * 3] = base.r * shade;
    colors[i * 3 + 1] = base.g * shade;
    colors[i * 3 + 2] = base.b * shade;
  }
  geometry.setAttribute("color", new THREE.BufferAttribute(colors, 3));
  return geometry;
}

function roundedPath(THREE, points, radius) {
  const path = new THREE.CurvePath();
  let prev = points[0].clone();
  for (let i = 1; i < points.length - 1; i++) {
    const cur = points[i];
    const next = points[i + 1];
    const inDir = new THREE.Vector3().subVectors(cur, prev);
    const outDir = new THREE.Vector3().subVectors(next, cur);
    const inLen = inDir.length();
    const outLen = outDir.length();
    if (inLen < 1e-6 || outLen < 1e-6) continue;
    const r = Math.min(radius, inLen * 0.45, outLen * 0.45);
    const a = cur.clone().addScaledVector(inDir.normalize(), -r);
    const b = cur.clone().addScaledVector(outDir.normalize(), r);
    path.add(new THREE.LineCurve3(prev.clone(), a));
    path.add(new THREE.QuadraticBezierCurve3(a, cur.clone(), b));
    prev = b;
  }
  path.add(new THREE.LineCurve3(prev, points[points.length - 1].clone()));
  return path;
}

export function createModel(THREE) {
  const scene = new THREE.Scene();
  const camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.1, 40);
  const target = new THREE.Vector3(VIEW_TARGET.x, VIEW_TARGET.y, VIEW_TARGET.z);

  const hemi = new THREE.HemisphereLight(0xfff6e8, 0x8a8272, 1.2);
  scene.add(hemi);

  const key = new THREE.DirectionalLight(0xffffff, 2.1);
  key.position.set(-4.5, 9, 6);
  key.castShadow = true;
  key.shadow.mapSize.set(1024, 1024);
  key.shadow.camera.left = -5.5;
  key.shadow.camera.right = 5.5;
  key.shadow.camera.top = 5.5;
  key.shadow.camera.bottom = -5.5;
  key.shadow.camera.near = 1;
  key.shadow.camera.far = 26;
  key.shadow.bias = -0.0004;
  key.shadow.normalBias = 0.03;
  scene.add(key);

  const fill = new THREE.DirectionalLight(0xffe8d6, 0.45);
  fill.position.set(5, 4, -4);
  scene.add(fill);

  const surfaceMat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.9, metalness: 0 });
  const vermilionMat = new THREE.MeshStandardMaterial({ color: VERMILION, roughness: 0.9, metalness: 0 });
  const routeMat = new THREE.MeshStandardMaterial({
    color: VERMILION,
    roughness: 0.9,
    metalness: 0,
    emissive: VERMILION,
    emissiveIntensity: 0.06,
  });
  const signalMat = new THREE.MeshStandardMaterial({
    color: ACCENT,
    roughness: 0.9,
    metalness: 0,
    emissive: VERMILION,
    emissiveIntensity: 0.3,
  });
  const lineMat = new THREE.LineBasicMaterial({ color: MUTED, transparent: true, opacity: 0.55 });

  const ground = new THREE.Mesh(new THREE.PlaneGeometry(30, 30), new THREE.ShadowMaterial({ opacity: 0.16 }));
  ground.rotation.x = -Math.PI / 2;
  ground.position.y = -PLATE_LOW.h - 0.002;
  ground.receiveShadow = true;
  scene.add(ground);

  function addSolid(spec) {
    const geometry = paintGeometry(
      THREE,
      bevelBox(THREE, spec.w, spec.h, spec.d, spec.bevel === undefined ? BEVEL : spec.bevel),
      spec.color,
      spec.aoFloor === undefined ? 0.82 : spec.aoFloor
    );
    const mesh = new THREE.Mesh(geometry, spec.material || surfaceMat);
    mesh.position.set(spec.x, spec.baseY + spec.h / 2, spec.z);
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    scene.add(mesh);
    if (spec.edges !== false) {
      const outline = new THREE.LineSegments(new THREE.EdgesGeometry(geometry, 50), lineMat);
      outline.position.copy(mesh.position);
      scene.add(outline);
    }
    return mesh;
  }

  function addContour(width, depth, x, y, z, inset) {
    const hw = width / 2 - inset;
    const hd = depth / 2 - inset;
    const points = [
      new THREE.Vector3(-hw, 0, -hd),
      new THREE.Vector3(hw, 0, -hd),
      new THREE.Vector3(hw, 0, hd),
      new THREE.Vector3(-hw, 0, hd),
    ];
    const loop = new THREE.LineLoop(new THREE.BufferGeometry().setFromPoints(points), lineMat);
    loop.position.set(x, y, z);
    scene.add(loop);
  }

  // Two paper terraces: the low plate is the ground, the high plate carries the sender and router.
  addSolid({
    w: PLATE_LOW.w,
    h: PLATE_LOW.h,
    d: PLATE_LOW.d,
    x: PLATE_LOW.x,
    baseY: -PLATE_LOW.h,
    z: PLATE_LOW.z,
    color: PAPER_DARK,
    aoFloor: 0.86,
  });
  addSolid({
    w: PLATE_HIGH.w,
    h: PLATE_HIGH.h,
    d: PLATE_HIGH.d,
    x: PLATE_HIGH.x,
    baseY: 0,
    z: PLATE_HIGH.z,
    color: PAPER,
    aoFloor: 0.86,
  });

  addContour(PLATE_LOW.w, PLATE_LOW.d, PLATE_LOW.x, 0.006, PLATE_LOW.z, 0.3);
  addContour(PLATE_LOW.w, PLATE_LOW.d, PLATE_LOW.x, 0.006, PLATE_LOW.z, 0.62);
  addContour(PLATE_HIGH.w, PLATE_HIGH.d, PLATE_HIGH.x, PLATE_HIGH.h + 0.006, PLATE_HIGH.z, 0.26);

  // Sender: tall slab with an ink cap.
  addSolid({ w: 0.9, h: 1.3, d: 0.7, x: -2.3, baseY: PLATE_HIGH.h, z: 0.9, color: PAPER_DARK });
  addSolid({ w: 0.94, h: 0.05, d: 0.74, x: -2.3, baseY: PLATE_HIGH.h + 1.3, z: 0.9, color: INK, aoFloor: 1 });

  // Router: low block with an ink belt.
  addSolid({ w: 1.3, h: 0.45, d: 0.9, x: -0.5, baseY: PLATE_HIGH.h, z: -0.15, color: PAPER_DARK });
  addSolid({ w: 1.34, h: 0.1, d: 0.94, x: -0.5, baseY: PLATE_HIGH.h + 0.175, z: -0.15, color: INK, aoFloor: 1 });

  // Gate: both pillars are 1.25 tall from y = 0; the left one is seated in the high plate,
  // so both tops line up at y = 1.25 under the vermilion bar.
  addSolid({ w: 0.18, h: 1.25, d: 0.18, x: 1.05, baseY: 0, z: 0.3, color: INK, aoFloor: 0.85 });
  addSolid({ w: 0.18, h: 1.25, d: 0.18, x: 1.95, baseY: 0, z: 0.3, color: INK, aoFloor: 0.85 });
  addSolid({
    w: 1.2,
    h: 0.14,
    d: 0.26,
    x: 1.5,
    baseY: 1.15,
    z: 0.3,
    color: VERMILION,
    material: vermilionMat,
    aoFloor: 1,
  });

  // World: an upright ring facing the camera, outer radius 0.77 so its base touches y = 0.
  const worldRing = new THREE.Group();
  worldRing.position.set(RING_XZ.x, RING_MAJOR + RING_TUBE, RING_XZ.z);
  worldRing.rotation.y = CAMERA_AZIMUTH;
  const ring = new THREE.Mesh(new THREE.TorusGeometry(RING_MAJOR, RING_TUBE, 8, 40), vermilionMat);
  ring.castShadow = true;
  const innerRing = new THREE.Mesh(new THREE.TorusGeometry(0.44, 0.024, 6, 28), signalMat);
  worldRing.add(ring, innerRing);
  scene.add(worldRing);

  const V = (x, y, z) => new THREE.Vector3(x, y, z);

  // Fast route (WARP): sender -> router, then router -> ramp -> gate opening -> ring base.
  // The drop to the low plate starts at x = 1.32 so the tube stays on top of the high plate until its edge.
  const fastInPath = roundedPath(
    THREE,
    [V(-1.85, HIGH_Y, 0.62), V(-1.5, HIGH_Y, 0.34), V(-1.15, HIGH_Y, 0.05)],
    0.1
  );
  const fastOutPath = roundedPath(
    THREE,
    [
      V(0.15, HIGH_Y, -0.22),
      V(0.62, HIGH_Y, -0.12),
      V(1.0, HIGH_Y, 0.04),
      V(1.42, HIGH_Y, 0.3),
      V(1.5, LOW_Y, 0.3),
      V(1.9, LOW_Y, 0.1),
      V(2.3, LOW_Y, -0.22),
      V(RING_XZ.x, LOW_Y, -0.64),
    ],
    0.1
  );

  // Slow route (Tor): runs on the +Z side of the fast route, clears the gate and router,
  // and climbs the lower-right rim of the world ring.
  const slowPath = roundedPath(
    THREE,
    [
      V(-1.85, HIGH_Y, 1.2),
      V(-1.4, HIGH_Y, 1.12),
      V(-0.85, HIGH_Y, 0.98),
      V(-0.3, HIGH_Y, 0.9),
      V(0.3, HIGH_Y, 0.86),
      V(0.85, HIGH_Y, 0.84),
      V(1.42, HIGH_Y, 0.86),
      V(1.5, LOW_Y, 0.86),
      V(1.95, LOW_Y, 0.84),
      V(2.45, LOW_Y, 0.62),
      V(2.92, LOW_Y, 0.16),
      V(3.22, LOW_Y, -0.42),
      V(3.24, 0.16, -0.7),
      V(3.232, 0.373, -0.823),
    ],
    0.1
  );

  function addTube(path, segments) {
    const mesh = new THREE.Mesh(new THREE.TubeGeometry(path, segments, ROUTE_RADIUS, 6, false), routeMat);
    mesh.castShadow = true;
    scene.add(mesh);
    return mesh;
  }
  addTube(fastInPath, 20);
  addTube(fastOutPath, 56);

  const slowGroup = new THREE.Group();
  const dashGeometry = paintGeometry(THREE, new THREE.BoxGeometry(0.15, 0.05, 0.05), INK, 1);
  const slowLength = slowPath.getLength();
  const dashPeriod = 0.27;
  const dashCount = Math.max(1, Math.floor((slowLength - 0.15) / dashPeriod) + 1);
  const xAxis = new THREE.Vector3(1, 0, 0);
  for (let i = 0; i < dashCount; i++) {
    const u = (0.08 + i * dashPeriod + 0.075) / slowLength;
    if (u > 1) break;
    const dash = new THREE.Mesh(dashGeometry, surfaceMat);
    dash.position.copy(slowPath.getPointAt(u));
    dash.quaternion.setFromUnitVectors(xAxis, slowPath.getTangentAt(u).normalize());
    slowGroup.add(dash);
  }
  slowGroup.visible = false;
  scene.add(slowGroup);

  const pulseGeometry = new THREE.SphereGeometry(0.06, 8, 6);
  const fastPulseGroup = new THREE.Group();
  const slowPulseGroup = new THREE.Group();
  scene.add(fastPulseGroup, slowPulseGroup);

  function makePulses(group, count) {
    const list = [];
    for (let i = 0; i < count; i++) {
      const mesh = new THREE.Mesh(pulseGeometry, signalMat);
      group.add(mesh);
      list.push({ mesh, offset: i / count });
    }
    return list;
  }
  const fastPulses = makePulses(fastPulseGroup, 3);
  const slowPulses = makePulses(slowPulseGroup, 3);

  // Pulses travel the full fast path but hide while crossing the router body.
  const fastPulsePath = new THREE.CurvePath();
  fastPulsePath.add(fastInPath);
  fastPulsePath.add(new THREE.LineCurve3(fastInPath.getPoint(1), fastOutPath.getPoint(0)));
  fastPulsePath.add(fastOutPath);
  const insideRouter = (p) => p.x > -1.1 && p.x < 0.1 && p.z > -0.61 && p.z < 0.31;

  function movePulses(list, path, speed, seconds, hide) {
    for (const pulse of list) {
      const u = (seconds * speed + pulse.offset) % 1;
      const point = path.getPointAt(u);
      pulse.mesh.position.copy(point);
      pulse.mesh.visible = !(hide && hide(point));
    }
  }

  function update(seconds) {
    movePulses(fastPulses, fastPulsePath, 0.22, seconds, insideRouter);
    movePulses(slowPulses, slowPath, 0.14, seconds);
    innerRing.scale.setScalar(1 + Math.sin(seconds * 1.7) * 0.04);
  }

  function setMode(next) {
    const tor = next === "tor";
    routeMat.color.set(tor ? MUTED : VERMILION);
    routeMat.emissive.set(tor ? MUTED : VERMILION);
    routeMat.emissiveIntensity = tor ? 0 : 0.06;
    signalMat.color.set(tor ? INK : ACCENT);
    signalMat.emissive.set(tor ? INK : VERMILION);
    signalMat.emissiveIntensity = tor ? 0 : 0.3;
    slowGroup.visible = tor;
    slowPulseGroup.visible = tor;
    fastPulseGroup.visible = !tor;
  }

  function setAzimuth(azimuth) {
    const ce = Math.cos(CAMERA_ELEVATION);
    camera.position.set(
      target.x + Math.sin(azimuth) * ce * CAMERA_DISTANCE,
      target.y + Math.sin(CAMERA_ELEVATION) * CAMERA_DISTANCE,
      target.z + Math.cos(azimuth) * ce * CAMERA_DISTANCE
    );
    camera.lookAt(target);
  }

  function setViewport(aspect) {
    const halfHeight = VIEW_HEIGHT / 2;
    camera.left = -halfHeight * aspect;
    camera.right = halfHeight * aspect;
    camera.top = halfHeight;
    camera.bottom = -halfHeight;
    camera.updateProjectionMatrix();
  }

  function dispose() {
    scene.traverse((object) => {
      if (object.geometry) object.geometry.dispose();
      if (object.material) object.material.dispose();
    });
  }

  setAzimuth(CAMERA_AZIMUTH);
  setMode("warp");
  update(0);

  return { scene, camera, setMode, setAzimuth, setViewport, update, dispose, routes: { fastIn: fastInPath, fastOut: fastOutPath, pulse: fastPulsePath, slow: slowPath } };
}

function makeGrainTexture(THREE) {
  const size = GRAIN_SIZE;
  const data = new Uint8Array(size * size * 4);
  let seed = 1337;
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 4294967296;
  };
  // Balanced specks (dark ink and light paper) keep the mean tone equal to the page paper.
  for (let i = 0; i < size * size; i++) {
    const v = rand() * 2 - 1;
    const dark = v < 0;
    const a = Math.abs(v);
    data[i * 4] = dark ? 23 : 255;
    data[i * 4 + 1] = dark ? 21 : 252;
    data[i * 4 + 2] = dark ? 18 : 245;
    data[i * 4 + 3] = Math.floor(a * a * GRAIN_STRENGTH);
  }
  const texture = new THREE.DataTexture(data, size, size, THREE.RGBAFormat);
  texture.wrapS = THREE.RepeatWrapping;
  texture.wrapT = THREE.RepeatWrapping;
  texture.magFilter = THREE.LinearFilter;
  texture.minFilter = THREE.LinearFilter;
  texture.needsUpdate = true;
  return texture;
}

export async function initScene(canvas) {
  const THREE = await import("./assets/vendor/three/three.module.min.js");
  const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;

  const renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true, preserveDrawingBuffer: true });
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
  renderer.setClearColor(0x000000, 0);
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFShadowMap;

  const model = createModel(THREE);

  // Paper grain pass drawn over the scene on every frame.
  const grainTexture = makeGrainTexture(THREE);
  const grainScene = new THREE.Scene();
  const grainCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);
  const grainMaterial = new THREE.MeshBasicMaterial({
    map: grainTexture,
    transparent: true,
    depthTest: false,
    depthWrite: false,
    toneMapped: false,
  });
  const grainMesh = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), grainMaterial);
  grainScene.add(grainMesh);

  function render() {
    renderer.render(model.scene, model.camera);
    renderer.autoClear = false;
    renderer.clearDepth();
    renderer.render(grainScene, grainCamera);
    renderer.autoClear = true;
  }

  let running = false;
  let visible = true;
  let raf = 0;
  let lastT = 0;

  function resize() {
    const width = Math.max(1, canvas.clientWidth);
    const height = Math.max(1, canvas.clientHeight);
    renderer.setSize(width, height, false);
    grainTexture.repeat.set(canvas.width / GRAIN_SIZE, canvas.height / GRAIN_SIZE);
    model.setViewport(width / height);
    if (!running || !visible) render();
  }
  resize();

  let azimuth = CAMERA_AZIMUTH;
  let dragAzimuth = CAMERA_AZIMUTH;
  let dragging = false;
  let dragStartX = 0;
  let dragStartAzimuth = CAMERA_AZIMUTH;

  function clampAzimuth(value) {
    return Math.max(CAMERA_AZIMUTH - ORBIT_LIMIT, Math.min(CAMERA_AZIMUTH + ORBIT_LIMIT, value));
  }

  function onPointerDown(event) {
    if (event.button !== undefined && event.button !== 0) return;
    dragging = true;
    dragStartX = event.clientX;
    dragStartAzimuth = azimuth;
    dragAzimuth = azimuth;
    if (canvas.setPointerCapture) {
      try {
        canvas.setPointerCapture(event.pointerId);
      } catch {
        // Synthetic events have no active pointer; dragging still tracks pointermove on the canvas.
      }
    }
  }

  function onPointerMove(event) {
    if (!dragging) return;
    dragAzimuth = clampAzimuth(dragStartAzimuth - (event.clientX - dragStartX) * 0.006);
    if (reduced) {
      azimuth = dragAzimuth;
      model.setAzimuth(azimuth);
      render();
    }
  }

  function endDrag() {
    if (!dragging) return;
    dragging = false;
    if (reduced) {
      azimuth = CAMERA_AZIMUTH;
      model.setAzimuth(azimuth);
      render();
    }
  }

  canvas.addEventListener("pointerdown", onPointerDown);
  canvas.addEventListener("pointermove", onPointerMove);
  canvas.addEventListener("pointerup", endDrag);
  canvas.addEventListener("pointercancel", endDrag);
  canvas.addEventListener("lostpointercapture", endDrag);

  function frame(t) {
    raf = 0;
    if (!running || !visible) return;
    raf = requestAnimationFrame(frame);
    if (t - lastT < 33) return;
    lastT = t;
    if (dragging) {
      azimuth = dragAzimuth;
    } else if (azimuth !== CAMERA_AZIMUTH) {
      azimuth += (CAMERA_AZIMUTH - azimuth) * 0.14;
      if (Math.abs(CAMERA_AZIMUTH - azimuth) < 0.002) azimuth = CAMERA_AZIMUTH;
    }
    model.setAzimuth(azimuth);
    model.update(t / 1000);
    render();
  }

  const resizeObserver = new ResizeObserver(resize);
  resizeObserver.observe(canvas);

  let intersectionObserver = null;
  if ("IntersectionObserver" in window) {
    intersectionObserver = new IntersectionObserver(
      (entries) => {
        visible = entries[0].isIntersecting;
        if (visible && running && !raf) raf = requestAnimationFrame(frame);
      },
      { threshold: 0.05 }
    );
    intersectionObserver.observe(canvas);
  }

  // Reduced motion: one static frame, no loop; drag, resize and mode clicks still render.
  if (!reduced) {
    running = true;
    raf = requestAnimationFrame(frame);
  }

  return {
    highlight(mode) {
      model.setMode(mode);
      render();
    },
    dispose() {
      running = false;
      if (raf) cancelAnimationFrame(raf);
      raf = 0;
      resizeObserver.disconnect();
      if (intersectionObserver) intersectionObserver.disconnect();
      canvas.removeEventListener("pointerdown", onPointerDown);
      canvas.removeEventListener("pointermove", onPointerMove);
      canvas.removeEventListener("pointerup", endDrag);
      canvas.removeEventListener("pointercancel", endDrag);
      canvas.removeEventListener("lostpointercapture", endDrag);
      model.dispose();
      grainMesh.geometry.dispose();
      grainMaterial.dispose();
      grainTexture.dispose();
      renderer.dispose();
    },
  };
}
