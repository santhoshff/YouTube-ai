/* The 3D factory at the top of the Approve screen.
   Seven agent pods stand on a platform; in front, a lamp board shows the real gates of the
   video that needs you. Green pods are agents that are ready. The scene only draws what the
   app tells it through update(); it never reads or changes any data itself.
   Built into vendor/scene3d.js with `npm run build:3d`. */
import {
  WebGLRenderer, Scene, PerspectiveCamera, Group, Mesh, Shape, ExtrudeGeometry, CapsuleGeometry,
  SphereGeometry, CylinderGeometry, CircleGeometry, PlaneGeometry, MeshStandardMaterial, MeshBasicMaterial,
  HemisphereLight, DirectionalLight, CanvasTexture, SRGBColorSpace, AdditiveBlending
} from 'three';

const LAMP = { go: 0x1da463, hold: 0xe8a21f, stop: 0xcf3a2f, off: 0x55607a };
const POD_COUNT = 7;

const PALETTE = {
  light: { plate: 0xffffff, base: 0xc9d1de, off: 0xaab3c4, head: 0xf4f6fa, ready: 0x1da463, housing: 0x16202f, visor: 0x0e1522, hemi: 1.7, sun: 2.3 },
  dark: { plate: 0x24324d, base: 0x111a2b, off: 0x56658a, head: 0xc9d4e8, ready: 0x25b872, housing: 0x070b13, visor: 0x04070d, hemi: 1.3, sun: 1.9 }
};

function isDark() {
  const root = document.documentElement;
  if (root.getAttribute('data-theme') === 'dark') return true;
  if (root.getAttribute('data-theme') === 'light') return false;
  return !!(window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
}

function roundedRect(w, h, r) {
  const s = new Shape();
  const x = -w / 2, y = -h / 2;
  s.moveTo(x + r, y);
  s.lineTo(x + w - r, y); s.quadraticCurveTo(x + w, y, x + w, y + r);
  s.lineTo(x + w, y + h - r); s.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
  s.lineTo(x + r, y + h); s.quadraticCurveTo(x, y + h, x, y + h - r);
  s.lineTo(x, y + r); s.quadraticCurveTo(x, y, x + r, y);
  return s;
}

function slab(w, h, r, depth, bevel) {
  return new ExtrudeGeometry(roundedRect(w, h, r), {
    depth, bevelEnabled: true, bevelThickness: bevel, bevelSize: bevel, bevelSegments: 4, curveSegments: 14
  });
}

function radialTexture(rgb, innerAlpha) {
  const c = document.createElement('canvas');
  c.width = c.height = 64;
  const g = c.getContext('2d');
  const grad = g.createRadialGradient(32, 32, 0, 32, 32, 32);
  grad.addColorStop(0, 'rgba(' + rgb + ',' + innerAlpha + ')');
  grad.addColorStop(1, 'rgba(' + rgb + ',0)');
  g.fillStyle = grad;
  g.fillRect(0, 0, 64, 64);
  const t = new CanvasTexture(c);
  t.colorSpace = SRGBColorSpace;
  return t;
}

const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const easeOut = p => 1 - Math.pow(1 - clamp(p, 0, 1), 3);

// Ask the browser first, so a phone without WebGL hides the card quietly instead of printing errors.
function hasWebGL() {
  try {
    const c = document.createElement('canvas');
    return !!(c.getContext('webgl2') || c.getContext('webgl'));
  } catch (e) { return false; }
}

function mount(host, onFail) {
  let renderer;
  if (!hasWebGL()) { if (onFail) onFail(); return null; }
  try {
    renderer = new WebGLRenderer({ antialias: true, alpha: true, powerPreference: 'low-power' });
    if (!renderer.getContext()) throw new Error('no webgl');
  } catch (e) {
    if (onFail) onFail();
    return null;
  }
  const reduced = !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  renderer.setClearColor(0x000000, 0);
  const canvas = renderer.domElement;
  canvas.setAttribute('aria-hidden', 'true');
  host.appendChild(canvas);

  const scene = new Scene();
  const camera = new PerspectiveCamera(32, 2, 0.1, 80);
  const world = new Group();
  scene.add(world);

  const hemi = new HemisphereLight(0xffffff, 0x8f9bb3, 1.7);
  const sun = new DirectionalLight(0xffffff, 2.3);
  sun.position.set(3, 7, 6);
  const fill = new DirectionalLight(0xbfd0ff, 0.7);
  fill.position.set(-6, 3, 3);
  scene.add(hemi, sun, fill);

  const std = (color, rough, metal) => new MeshStandardMaterial({ color, roughness: rough, metalness: metal || 0 });
  const plateMat = std(0xffffff, 0.55);
  const baseMat = std(0xc9d1de, 0.7);
  const housingMat = std(0x16202f, 0.35, 0.1);
  const visorMat = std(0x0e1522, 0.15, 0.2);

  // Platform: two stacked slabs so it reads as a thick tile.
  const platform = new Mesh(slab(10.4, 6.2, 0.9, 0.3, 0.07), plateMat);
  platform.rotation.x = -Math.PI / 2;
  platform.position.y = -0.37;
  const base = new Mesh(slab(11.2, 6.9, 1.1, 0.14, 0.05), baseMat);
  base.rotation.x = -Math.PI / 2;
  base.position.y = -0.72;
  world.add(base, platform);

  const shadowTex = radialTexture('0,0,0', 0.34);
  const blob = (w, d, x, z) => {
    const m = new Mesh(new PlaneGeometry(w, d), new MeshBasicMaterial({ map: shadowTex, transparent: true, depthWrite: false }));
    m.rotation.x = -Math.PI / 2;
    m.position.set(x, 0.012, z);
    world.add(m);
    return m;
  };

  // Seven agent pods.
  const pods = [];
  for (let i = 0; i < POD_COUNT; i++) {
    const g = new Group();
    const x = (i - (POD_COUNT - 1) / 2) * 1.38;
    g.position.set(x, 0, -1.05);
    const bodyMat = std(0xaab3c4, 0.42, 0.05);
    const headMat = std(0xf4f6fa, 0.3, 0.02);
    const eyeMat = new MeshStandardMaterial({ color: 0x222222, emissive: 0x55607a, emissiveIntensity: 0.7, roughness: 0.3 });
    const foot = new Mesh(new CylinderGeometry(0.46, 0.5, 0.12, 36), bodyMat);
    foot.position.y = 0.06;
    const body = new Mesh(new CapsuleGeometry(0.3, 0.36, 10, 28), bodyMat);
    body.position.y = 0.66;
    const head = new Group();
    head.position.y = 1.32;
    const skull = new Mesh(new SphereGeometry(0.31, 36, 26), headMat);
    const visor = new Mesh(new SphereGeometry(0.3, 28, 20), visorMat);
    visor.scale.set(0.82, 0.5, 0.55);
    visor.position.set(0, 0.02, 0.21);
    const eyeL = new Mesh(new SphereGeometry(0.052, 16, 12), eyeMat);
    const eyeR = new Mesh(new SphereGeometry(0.052, 16, 12), eyeMat);
    eyeL.position.set(-0.1, 0.03, 0.4);
    eyeR.position.set(0.1, 0.03, 0.4);
    const stem = new Mesh(new CylinderGeometry(0.018, 0.018, 0.22, 10), headMat);
    stem.position.y = 0.4;
    const tip = new Mesh(new SphereGeometry(0.06, 16, 12), eyeMat);
    tip.position.y = 0.54;
    head.add(skull, visor, eyeL, eyeR, stem, tip);
    g.add(foot, body, head);
    if (i === 0) g.scale.setScalar(1.28); // the manager is a little bigger
    else g.scale.setScalar(1.14);
    world.add(g);
    blob(1.6, 1.6, x, -1.05);
    pods.push({ g, head, bodyMat, headMat, eyeMat, ready: false, baseScale: i === 0 ? 1.28 : 1.14 });
  }

  // Lamp board.
  const housing = new Mesh(slab(6.2, 0.95, 0.42, 0.5, 0.08), housingMat);
  housing.position.set(0, 0.56, 2.0);
  world.add(housing);
  blob(7.2, 1.7, 0, 2.3);
  const glowTex = radialTexture('255,255,255', 0.95);
  let lamps = [];
  const lampGroup = new Group();
  world.add(lampGroup);

  function buildLamps(n) {
    lampGroup.clear();
    lamps = [];
    const spacing = n > 5 ? 0.98 : 1.1;
    for (let i = 0; i < n; i++) {
      const mat = new MeshStandardMaterial({ color: 0x55607a, emissive: 0x55607a, emissiveIntensity: 0.4, roughness: 0.25, metalness: 0 });
      const dome = new Mesh(new SphereGeometry(0.31, 32, 24), mat);
      dome.scale.set(1, 1, 0.62);
      const x = (i - (n - 1) / 2) * spacing;
      dome.position.set(x, 0.56, 2.67);
      const glow = new Mesh(new PlaneGeometry(1.9, 1.9), new MeshBasicMaterial({
        map: glowTex, color: 0x55607a, transparent: true, opacity: 0, depthWrite: false, blending: AdditiveBlending
      }));
      glow.position.set(x, 0.56, 3.02);
      lampGroup.add(dome, glow);
      lamps.push({ mat, glow, kind: 'off' });
    }
  }
  buildLamps(5);

  // ---- theme
  let dark = null;
  function applyPalette() {
    const d = isDark();
    if (d === dark) return;
    dark = d;
    const p = d ? PALETTE.dark : PALETTE.light;
    plateMat.color.setHex(p.plate);
    baseMat.color.setHex(p.base);
    housingMat.color.setHex(p.housing);
    visorMat.color.setHex(p.visor);
    hemi.intensity = p.hemi;
    sun.intensity = p.sun;
    pods.forEach(applyPod);
    dirty = true;
  }
  function applyPod(pod) {
    const p = dark ? PALETTE.dark : PALETTE.light;
    pod.bodyMat.color.setHex(pod.ready ? p.ready : p.off);
    pod.headMat.color.setHex(p.head);
    const eye = pod.ready ? LAMP.go : LAMP.off;
    pod.eyeMat.emissive.setHex(eye);
    pod.eyeMat.emissiveIntensity = pod.ready ? 1.3 : 0.35;
  }

  // ---- data from the app
  function update(data) {
    if (!data) return;
    if (Array.isArray(data.agents)) {
      data.agents.slice(0, POD_COUNT).forEach((a, i) => { pods[i].ready = !!a; });
    }
    if (Array.isArray(data.lamps)) {
      const kinds = data.lamps.slice(0, 6).map(k => LAMP[k] ? k : 'off');
      const want = kinds.length || 5;
      if (want !== lamps.length) buildLamps(want);
      lamps.forEach((l, i) => { l.kind = kinds[i] || 'off'; });
    }
    dark = null;
    applyPalette();
    lamps.forEach(l => {
      const c = LAMP[l.kind];
      l.mat.color.setHex(c);
      l.mat.emissive.setHex(c);
      l.glow.material.color.setHex(c);
    });
    dirty = true;
    kick();
  }

  // ---- size and camera
  function resize() {
    const w = Math.max(1, host.clientWidth), h = Math.max(1, host.clientHeight);
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    const vh = 2 * Math.tan((camera.fov * Math.PI) / 360);
    const d = Math.max(12.6 / (vh * camera.aspect), 7.2 / vh);
    camera.position.set(0, d * 0.56, d * 0.83);
    camera.lookAt(0, 0.55, 0.5);
    camera.updateProjectionMatrix();
    dirty = true;
  }

  // ---- drag to turn
  let yaw = 0, yawTarget = 0, dragStart = null;
  canvas.style.touchAction = 'pan-y';
  canvas.addEventListener('pointerdown', e => {
    dragStart = { x: e.clientX, yaw: yawTarget };
    try { canvas.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
  });
  canvas.addEventListener('pointermove', e => {
    if (!dragStart) return;
    yawTarget = clamp(dragStart.yaw + (e.clientX - dragStart.x) * 0.0065, -0.75, 0.75);
    kick();
  });
  const release = () => { dragStart = null; yawTarget = 0; kick(); };
  canvas.addEventListener('pointerup', release);
  canvas.addEventListener('pointercancel', release);

  // ---- animation
  let raf = 0, dirty = true, visible = true, last = 0, born = 0;

  function animate(t, dt) {
    const k = 1 - Math.exp(-dt * 9);
    yaw += (yawTarget - yaw) * k;
    const grow = reduced ? 1 : easeOut((t - born) / 1.1);
    world.scale.setScalar(0.9 + 0.1 * grow);
    world.rotation.y = yaw + (reduced ? 0 : Math.sin(t * 0.35) * 0.09);
    pods.forEach((p, i) => {
      const e = reduced ? 1 : easeOut((t - born - 0.15 - i * 0.09) / 0.7);
      p.g.scale.setScalar(Math.max(0.001, e) * p.baseScale);
      p.g.position.y = (1 - e) * -0.9 + (reduced ? 0 : Math.sin(t * 1.3 + i * 0.8) * 0.035);
      p.head.rotation.y = reduced ? 0 : Math.sin(t * 0.6 + i * 1.7) * 0.28;
      p.head.rotation.z = reduced ? 0 : Math.sin(t * 0.9 + i) * 0.05;
    });
    lamps.forEach((l, i) => {
      let pulse = 1;
      if (!reduced) {
        if (l.kind === 'hold') pulse = 0.8 + 0.32 * Math.sin(t * 2.2 + i);
        else if (l.kind === 'stop') pulse = 0.85 + 0.3 * Math.sin(t * 3.6 + i);
        else if (l.kind === 'go') pulse = 0.95 + 0.06 * Math.sin(t * 1.4 + i);
      }
      const on = l.kind !== 'off';
      l.mat.emissiveIntensity = on ? 1.05 * pulse : 0.3;
      l.glow.material.opacity = on ? 0.5 * pulse : 0;
    });
    return !reduced || Math.abs(yaw - yawTarget) > 0.002 || grow < 1;
  }

  function frame(now) {
    raf = 0;
    if (!born) born = now / 1000;
    const dt = Math.min(0.05, last ? (now - last) / 1000 : 0.016);
    last = now;
    const more = animate(now / 1000, dt);
    renderer.render(scene, camera);
    dirty = false;
    if (visible && (more || dirty)) raf = requestAnimationFrame(frame);
    else last = 0;
  }
  function kick() { if (!raf && visible) raf = requestAnimationFrame(frame); }

  if (window.IntersectionObserver) {
    new IntersectionObserver(entries => {
      visible = entries[0].isIntersecting && !document.hidden;
      if (visible) kick();
    }).observe(host);
  }
  document.addEventListener('visibilitychange', () => {
    visible = !document.hidden;
    if (visible) kick();
  });
  if (window.ResizeObserver) new ResizeObserver(resize).observe(host);
  window.addEventListener('resize', resize);
  if (window.matchMedia) {
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    (mq.addEventListener ? mq.addEventListener.bind(mq, 'change') : mq.addListener.bind(mq))(() => { dark = null; applyPalette(); kick(); });
  }
  canvas.addEventListener('webglcontextlost', e => e.preventDefault());
  canvas.addEventListener('webglcontextrestored', () => { dirty = true; kick(); });

  applyPalette();
  pods.forEach(applyPod);
  resize();
  kick();
  return { update, canvas };
}

let instance = null;
let pending = null;

window.Reelworks3D = {
  mount(host, onFail) {
    if (instance) return true;
    instance = mount(host, onFail);
    if (instance && pending) instance.update(pending);
    return !!instance;
  },
  update(data) {
    pending = data;
    if (instance) instance.update(data);
  }
};
window.dispatchEvent(new Event('reelworks3d'));
