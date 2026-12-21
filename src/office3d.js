/* The Office page: an evening scene where the agents sit at their desks.
   Six desks in two rows and the manager standing by the lamp with her phone. Agents that are
   built type at lit screens; the others sit idle with dark screens and a small "z". The scene
   only draws what the app tells it through update(); it never reads or changes any data.
   Built into vendor/office3d.js with `npm run build:3d`. */
import {
  WebGLRenderer, Scene, PerspectiveCamera, Group, Mesh, Shape, ExtrudeGeometry, SphereGeometry, CylinderGeometry,
  BoxGeometry, PlaneGeometry, ConeGeometry, MeshStandardMaterial, MeshBasicMaterial, HemisphereLight,
  DirectionalLight, PointLight, CanvasTexture, SRGBColorSpace, Sprite, SpriteMaterial, AdditiveBlending
} from 'three';
import { createRobot, ROLES } from './robot.js';

const COUNT = 7;
const SCALE = 0.7;
const DESK_Y = 0.46;
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
const easeOut = p => 1 - Math.pow(1 - clamp(p, 0, 1), 3);
const smooth = p => { const x = clamp(p, 0, 1); return x * x * (3 - 2 * x); };
const hex = n => '#' + n.toString(16).padStart(6, '0');

// Where each agent works. Index matches ROLES; the manager stands by the lamp instead.
const SEATS = [
  null,
  { x: -2.4, z: -2.15 }, // Research
  { x: 0, z: -2.15 },    // Source video
  { x: 2.4, z: -2.15 },  // Editor
  { x: -2.4, z: 0.55 },  // Thumbnail and title
  { x: 0, z: 0.55 },     // SEO
  { x: 2.4, z: 0.55 }    // Uploader
];
const MANAGER = { x: 3.1, z: 2.3 };

function hasWebGL() {
  try {
    const c = document.createElement('canvas');
    return !!(c.getContext('webgl2') || c.getContext('webgl'));
  } catch (e) { return false; }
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
    depth, bevelEnabled: true, bevelThickness: bevel, bevelSize: bevel, bevelSegments: 3, curveSegments: 10
  });
}
function canvasTex(w, h, draw) {
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  const g = c.getContext('2d');
  draw(g, w, h);
  const t = new CanvasTexture(c);
  t.colorSpace = SRGBColorSpace;
  return { tex: t, g, canvas: c };
}
function radialTexture(rgb, innerAlpha) {
  return canvasTex(64, 64, (g) => {
    const grad = g.createRadialGradient(32, 32, 0, 32, 32, 32);
    grad.addColorStop(0, 'rgba(' + rgb + ',' + innerAlpha + ')');
    grad.addColorStop(1, 'rgba(' + rgb + ',0)');
    g.fillStyle = grad;
    g.fillRect(0, 0, 64, 64);
  }).tex;
}

/* The evening sky behind the big window. */
function skyTexture() {
  return canvasTex(512, 256, (g, w, h) => {
    const sky = g.createLinearGradient(0, 0, 0, h);
    sky.addColorStop(0, '#171a48');
    sky.addColorStop(0.45, '#4d3a7c');
    sky.addColorStop(0.72, '#d9644f');
    sky.addColorStop(0.9, '#ffb468');
    sky.addColorStop(1, '#ffd79a');
    g.fillStyle = sky; g.fillRect(0, 0, w, h);
    for (let i = 0; i < 40; i++) {
      g.fillStyle = 'rgba(255,255,255,' + (0.25 + ((i * 37) % 10) / 20) + ')';
      g.fillRect((i * 97) % w, (i * 53) % (h * 0.4), 1.6, 1.6);
    }
    const sun = g.createRadialGradient(w * 0.7, h * 0.92, 2, w * 0.7, h * 0.92, 90);
    sun.addColorStop(0, 'rgba(255,240,200,1)');
    sun.addColorStop(0.25, 'rgba(255,190,110,.75)');
    sun.addColorStop(1, 'rgba(255,150,90,0)');
    g.fillStyle = sun; g.fillRect(0, 0, w, h);
    g.fillStyle = '#2a1f45';
    const heights = [60, 90, 52, 110, 70, 95, 48, 120, 66, 84, 58, 100, 74, 90];
    heights.forEach((bh, i) => {
      const bw = w / heights.length;
      g.fillRect(i * bw, h - bh * 0.62, bw - 3, bh * 0.62);
      g.fillStyle = '#ffd27a';
      for (let k = 0; k < 6; k++) {
        if ((i * 7 + k * 3) % 4 === 0) g.fillRect(i * bw + 6 + (k % 2) * 12, h - bh * 0.62 + 6 + Math.floor(k / 2) * 12, 5, 6);
      }
      g.fillStyle = '#2a1f45';
    });
  }).tex;
}

function signTexture() {
  return canvasTex(512, 128, (g, w, h) => {
    g.clearRect(0, 0, w, h);
    g.font = '800 62px system-ui, -apple-system, "Segoe UI", sans-serif';
    g.textAlign = 'center'; g.textBaseline = 'middle';
    g.shadowColor = '#ff5fa8'; g.shadowBlur = 24;
    g.fillStyle = '#ffd0e6';
    g.fillText('REELWORKS', w / 2, h / 2 + 2);
    g.shadowBlur = 8;
    g.fillText('REELWORKS', w / 2, h / 2 + 2);
  }).tex;
}

function zTexture() {
  return canvasTex(64, 64, (g) => {
    g.font = '800 44px system-ui, sans-serif';
    g.textAlign = 'center'; g.textBaseline = 'middle';
    g.shadowColor = '#9db6ff'; g.shadowBlur = 8;
    g.fillStyle = '#e8eeff';
    g.fillText('z', 32, 34);
  }).tex;
}

/* ---------- what each screen shows ---------- */

const SW = 192, SH = 120;
const SCREEN_LABEL = { research: 'TOPICS', source: 'CLIPS', editor: 'TIMELINE', thumb: 'TITLE', seo: 'REACH', uploader: 'UPLOAD' };

function drawScreen(key, accent, g, t, on) {
  const a = hex(accent);
  g.textBaseline = 'alphabetic';
  g.fillStyle = '#0d1424'; g.fillRect(0, 0, SW, SH);
  if (!on) {
    g.fillStyle = '#18213a'; g.fillRect(0, 0, SW, 12);
    g.fillStyle = '#2a3558';
    g.beginPath(); g.arc(SW / 2, SH / 2 - 14, 9, 0, Math.PI * 2); g.fill();
    g.fillStyle = '#0d1424';
    g.beginPath(); g.arc(SW / 2 + 5, SH / 2 - 17, 8, 0, Math.PI * 2); g.fill();
    g.fillStyle = '#4a5a88'; g.font = '700 12px system-ui, sans-serif'; g.textAlign = 'center';
    g.fillText('standing by', SW / 2, SH / 2 + 14);
    return;
  }
  g.fillStyle = a; g.fillRect(0, 0, SW, 13);
  g.fillStyle = 'rgba(255,255,255,.92)'; g.font = '800 9px system-ui, sans-serif'; g.textAlign = 'left';
  g.fillText(SCREEN_LABEL[key] || '', 6, 10);
  if (key === 'research') {
    const widths = [112, 92, 128, 78, 104];
    const active = Math.floor(t * 1.3) % 5;
    for (let r = 0; r < 5; r++) {
      const y = 21 + r * 19;
      if (r === active) { g.fillStyle = '#1f2d52'; g.fillRect(4, y - 3, SW - 8, 17); }
      g.fillStyle = r === active ? a : '#3a4670'; g.beginPath(); g.arc(13, y + 5, 4, 0, 7); g.fill();
      g.fillStyle = r === active ? '#e8eeff' : '#6f7da8'; g.fillRect(24, y + 2, widths[r], 6);
      g.fillStyle = r === active ? '#7df0b0' : '#4a5a88'; g.font = '800 10px system-ui, sans-serif'; g.textAlign = 'right';
      g.fillText(String(94 - r * 7), SW - 8, y + 9);
    }
  } else if (key === 'source') {
    const fr = g.createLinearGradient(0, 20, SW, 92);
    fr.addColorStop(0, '#3a2a78'); fr.addColorStop(1, '#a14fb0');
    g.fillStyle = fr; g.fillRect(10, 21, SW - 20, 68);
    g.fillStyle = 'rgba(255,214,150,.95)'; g.beginPath(); g.arc(SW * 0.72, 42, 9, 0, 7); g.fill();
    g.fillStyle = 'rgba(255,255,255,.9)'; g.beginPath(); g.moveTo(SW / 2 - 7, 40); g.lineTo(SW / 2 - 7, 70); g.lineTo(SW / 2 + 13, 55); g.fill();
    g.fillStyle = '#26324f'; g.fillRect(10, 99, SW - 20, 6);
    g.fillStyle = a; g.fillRect(10, 99, (SW - 20) * ((t * 0.12) % 1), 6);
  } else if (key === 'editor') {
    const tracks = [[[8, 52, '#f59e0b'], [66, 38, '#fbbf24'], [110, 72, '#f59e0b']], [[20, 70, '#60a5fa'], [96, 80, '#3b82f6']], [[8, 34, '#a78bfa'], [50, 60, '#8b5cf6'], [118, 62, '#a78bfa']]];
    tracks.forEach((row, i) => row.forEach(c => { g.fillStyle = c[2]; g.fillRect(c[0], 22 + i * 25, c[1], 18); }));
    const x = 8 + ((t * 26) % (SW - 16));
    g.fillStyle = '#ffffff'; g.fillRect(x, 17, 2, 92);
  } else if (key === 'thumb') {
    const im = g.createLinearGradient(8, 21, 98, 82);
    im.addColorStop(0, '#14b8a6'); im.addColorStop(1, '#4f46e5');
    g.fillStyle = im; g.fillRect(8, 21, 92, 62);
    g.fillStyle = 'rgba(255,255,255,.9)'; g.beginPath(); g.arc(34, 42, 10, 0, 7); g.fill();
    g.fillRect(14, 66, 80, 8);
    g.fillStyle = '#e8eeff'; g.fillRect(108, 24, 72, 8); g.fillRect(108, 38, 56, 8); g.fillRect(108, 52, 66, 8);
    g.fillStyle = '#6f7da8'; g.fillRect(108, 70, 72, 5); g.fillRect(108, 80, 48, 5);
    if (Math.floor(t * 2) % 2 === 0) { g.fillStyle = a; g.fillRect(8 + 0, 94, 3, 12); }
    g.fillStyle = '#6f7da8'; g.fillRect(16, 98, 70, 5);
  } else if (key === 'seo') {
    for (let i = 0; i < 6; i++) {
      const h = 18 + 14 * i + Math.sin(t * 1.6 + i) * 5;
      g.fillStyle = i === 5 ? '#7df0b0' : '#2f6b4d';
      g.fillRect(14 + i * 28, 104 - h, 20, h);
    }
    g.strokeStyle = '#ffffff'; g.lineWidth = 2; g.beginPath();
    for (let i = 0; i < 6; i++) { const y = 96 - (18 + 14 * i) - 8; if (i === 0) g.moveTo(24, y); else g.lineTo(24 + i * 28, y); }
    g.stroke();
  } else if (key === 'uploader') {
    g.fillStyle = '#ffb25a'; g.fillRect(SW / 2 - 14, 46, 28, 22);
    g.strokeStyle = '#ffb25a'; g.lineWidth = 4; g.beginPath(); g.arc(SW / 2, 46, 10, Math.PI, 0); g.stroke();
    g.fillStyle = '#0d1424'; g.beginPath(); g.arc(SW / 2, 56, 3, 0, 7); g.fill();
    g.fillStyle = '#e8eeff'; g.font = '800 12px system-ui, sans-serif'; g.textAlign = 'center';
    g.fillText('WAITING FOR YOUR OK', SW / 2, 86);
    g.fillStyle = '#26324f'; g.fillRect(24, 96, SW - 48, 6);
    g.fillStyle = a; g.fillRect(24, 96, 12 + 6 * (0.5 + 0.5 * Math.sin(t * 2)), 6);
  }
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
  const camera = new PerspectiveCamera(32, 1, 0.1, 80);
  const world = new Group();
  scene.add(world);

  // Evening light: warm low sun through the window, dusk sky above, a lamp by the manager.
  const hemi = new HemisphereLight(0x9a8fd8, 0x3d2c3c, 1.25);
  const sun = new DirectionalLight(0xffa860, 2.4);
  sun.position.set(-1.5, 3.2, -9);
  const fill = new DirectionalLight(0xa9bcff, 1.0);
  fill.position.set(-5, 6, 7);
  const lampLight = new PointLight(0xffb86b, 14, 9, 2);
  lampLight.position.set(3.7, 1.9, 1.3);
  scene.add(hemi, sun, fill, lampLight);

  const std = (color, rough, metal) => new MeshStandardMaterial({ color, roughness: rough, metalness: metal || 0 });
  const floorMat = std(0x7a5a44, 0.85);
  const rugMat = std(0x3d3a78, 0.95);
  const wallMat = std(0x5d4b78, 0.95);
  const trimMat = std(0x2a2140, 0.7);
  const deskMat = std(0xc89868, 0.6);
  const deskSideMat = std(0x8f6b49, 0.7);
  const darkMat = std(0x161c2c, 0.4, 0.2);
  const lightMat = std(0xdfe4f0, 0.5);
  const chairMat = std(0x2c3550, 0.7);
  const leafMat = std(0x2f9d63, 0.7);
  const potMat = std(0xc2674a, 0.8);

  const shadowTex = radialTexture('0,0,0', 0.42);
  const blob = (w, d, x, z, parent) => {
    const m = new Mesh(new PlaneGeometry(w, d), new MeshBasicMaterial({ map: shadowTex, transparent: true, depthWrite: false }));
    m.rotation.x = -Math.PI / 2;
    m.position.set(x, 0.012, z);
    (parent || world).add(m);
    return m;
  };

  // Room: floor tile, back wall with a window, a low side wall.
  const floor = new Mesh(slab(8.8, 7.6, 0.5, 0.2, 0.05), floorMat);
  floor.rotation.x = -Math.PI / 2;
  floor.position.set(0, -0.2, -0.15);
  const rug = new Mesh(new CylinderGeometry(1.15, 1.15, 0.025, 40), rugMat);
  rug.position.set(MANAGER.x - 0.1, 0.013, MANAGER.z);
  const backWall = new Mesh(new BoxGeometry(8.8, 3.5, 0.2), wallMat);
  backWall.position.set(0, 1.75, -4.0);
  const sideWall = new Mesh(new BoxGeometry(0.2, 3.5, 7.8), wallMat);
  sideWall.position.set(-4.5, 1.75, -0.1);
  const skirt = new Mesh(new BoxGeometry(8.8, 0.18, 0.06), trimMat);
  skirt.position.set(0, 0.09, -3.87);
  world.add(floor, rug, backWall, sideWall, skirt);

  const skyMat = new MeshBasicMaterial({ map: skyTexture(), toneMapped: false });
  const sky = new Mesh(new PlaneGeometry(6.4, 1.75), skyMat);
  sky.position.set(0, 1.85, -3.89);
  world.add(sky);
  const bar = (w, h, x, y) => { const m = new Mesh(new BoxGeometry(w, h, 0.1), trimMat); m.position.set(x, y, -3.84); world.add(m); };
  bar(6.6, 0.1, 0, 2.76); bar(6.6, 0.1, 0, 0.94);
  bar(0.1, 1.9, -3.3, 1.85); bar(0.1, 1.9, 3.3, 1.85);
  bar(0.07, 1.8, -1.07, 1.85); bar(0.07, 1.8, 1.07, 1.85);
  const sill = new Mesh(new BoxGeometry(6.9, 0.07, 0.28), trimMat);
  sill.position.set(0, 0.92, -3.75);
  world.add(sill);
  const signMat = new MeshBasicMaterial({ map: signTexture(), transparent: true, depthWrite: false, toneMapped: false });
  const sign = new Mesh(new PlaneGeometry(3.2, 0.8), signMat);
  sign.position.set(0, 3.15, -3.88);
  world.add(sign);
  const warm = radialTexture('255,170,100', 0.9);
  const windowGlow = new Mesh(new PlaneGeometry(7.5, 3), new MeshBasicMaterial({ map: warm, transparent: true, opacity: 0.2, depthWrite: false, blending: AdditiveBlending }));
  windowGlow.position.set(0, 1.5, -3.5);
  world.add(windowGlow);

  // Plant and floor lamp.
  const pot = new Mesh(new CylinderGeometry(0.26, 0.2, 0.34, 20), potMat);
  pot.position.set(-3.75, 0.17, 2.2);
  world.add(pot);
  for (let i = 0; i < 6; i++) {
    const leaf = new Mesh(new SphereGeometry(0.2, 14, 10), leafMat);
    const ang = (i / 6) * Math.PI * 2;
    leaf.scale.set(0.8, 1.7, 0.5);
    leaf.position.set(-3.75 + Math.cos(ang) * 0.17, 0.62 + (i % 2) * 0.12, 2.2 + Math.sin(ang) * 0.17);
    leaf.rotation.set(Math.sin(ang) * 0.5, 0, -Math.cos(ang) * 0.5);
    world.add(leaf);
  }
  blob(1, 1, -3.75, 2.2);
  const pole = new Mesh(new CylinderGeometry(0.03, 0.03, 1.5, 10), darkMat);
  pole.position.set(3.85, 0.75, 1.3);
  const shadeMat = new MeshStandardMaterial({ color: 0xffd9a0, emissive: 0xffb25a, emissiveIntensity: 1.4, roughness: 0.6 });
  const shade = new Mesh(new CylinderGeometry(0.2, 0.32, 0.36, 22, 1, true), shadeMat);
  shade.material.side = 2;
  shade.position.set(3.85, 1.62, 1.3);
  const lampFoot = new Mesh(new CylinderGeometry(0.2, 0.22, 0.04, 20), darkMat);
  lampFoot.position.set(3.85, 0.02, 1.3);
  world.add(pole, shade, lampFoot);
  blob(0.9, 0.9, 3.85, 1.3);
  const lampGlow = new Mesh(new PlaneGeometry(2.6, 2.6), new MeshBasicMaterial({ map: warm, transparent: true, opacity: 0.55, depthWrite: false, blending: AdditiveBlending }));
  lampGlow.position.set(3.85, 1.6, 1.62);
  world.add(lampGlow);

  // Desks, monitors, chairs.
  const screens = [];
  function buildDesk(i) {
    const seat = SEATS[i];
    const role = ROLES[i];
    const g = new Group();
    g.position.set(seat.x, 0, seat.z);
    const deskZ = -0.7;
    const top = new Mesh(new BoxGeometry(1.75, 0.07, 0.8), deskMat);
    top.position.set(0, DESK_Y - 0.035, deskZ);
    const legL = new Mesh(new BoxGeometry(0.06, DESK_Y - 0.07, 0.7), deskSideMat);
    legL.position.set(-0.8, (DESK_Y - 0.07) / 2, deskZ);
    const legR = legL.clone(); legR.position.x = 0.8;
    const stem = new Mesh(new CylinderGeometry(0.035, 0.05, 0.22, 10), darkMat);
    stem.position.set(0, DESK_Y + 0.11, deskZ - 0.2);
    const foot = new Mesh(new CylinderGeometry(0.2, 0.22, 0.025, 20), darkMat);
    foot.position.set(0, DESK_Y + 0.012, deskZ - 0.2);
    const bezel = new Mesh(new BoxGeometry(1.08, 0.68, 0.05), darkMat);
    bezel.position.set(0, DESK_Y + 0.6, deskZ - 0.2);
    const cv = canvasTex(SW, SH, () => {});
    const screen = new Mesh(new PlaneGeometry(0.98, 0.585), new MeshBasicMaterial({ map: cv.tex, toneMapped: false }));
    screen.position.set(0, DESK_Y + 0.6, deskZ - 0.17);
    const keys = new Mesh(new BoxGeometry(0.56, 0.025, 0.18), lightMat);
    keys.position.set(0, DESK_Y + 0.013, deskZ + 0.22);
    const mug = new Mesh(new CylinderGeometry(0.06, 0.055, 0.11, 14), std(role.accent, 0.5));
    mug.position.set(0.62, DESK_Y + 0.055, deskZ + 0.05);
    // chair
    const post = new Mesh(new CylinderGeometry(0.035, 0.035, 0.18, 10), darkMat);
    post.position.set(0, 0.11, 0);
    const base = new Mesh(new CylinderGeometry(0.26, 0.28, 0.03, 20), darkMat);
    base.position.set(0, 0.02, 0);
    const cushion = new Mesh(new CylinderGeometry(0.3, 0.3, 0.07, 24), chairMat);
    cushion.position.set(0, 0.2, 0);
    const back = new Mesh(new BoxGeometry(0.48, 0.34, 0.06), chairMat);
    back.position.set(0, 0.46, 0.34);
    g.add(top, legL, legR, stem, foot, bezel, screen, keys, mug, post, base, cushion, back);
    blob(1.9, 1.2, 0, -0.4, g);
    world.add(g);
    return { canvas: cv, screen };
  }
  for (let i = 1; i < COUNT; i++) screens[i] = buildDesk(i);

  // Robots.
  const zTex = zTexture();
  const robots = [];
  for (let i = 0; i < COUNT; i++) {
    const r = createRobot(i);
    const g = r.group;
    g.scale.setScalar(SCALE);
    const entry = { r, i, working: false, base: SCALE, x: 0, z: 0, zs: null, phase: i * 1.7 };
    if (i === 0) {
      g.position.set(MANAGER.x, 0, MANAGER.z);
      g.rotation.y = -0.45;
      r.pose('stand');
      const phone = new Mesh(new BoxGeometry(0.1, 0.2, 0.035), darkMat);
      phone.position.set(0, -0.05, 0);
      r.armR.hand.add(phone);
      entry.phone = phone;
      blob(1.1, 1.1, MANAGER.x, MANAGER.z);
    } else {
      const s = SEATS[i];
      g.position.set(s.x, 0, s.z);
      g.rotation.y = Math.PI;
      r.pose('sit');
      const z = new Sprite(new SpriteMaterial({ map: zTex, transparent: true, depthWrite: false, opacity: 0 }));
      z.scale.set(0.28, 0.28, 1);
      world.add(z);
      entry.zs = z;
      entry.x = s.x; entry.z = s.z;
      blob(0.9, 0.9, s.x, s.z + 0.05);
    }
    world.add(g);
    robots.push(entry);
  }

  // ---- data from the app
  let preview = false;
  function update(data) {
    if (!data) return;
    if (Array.isArray(data.agents)) data.agents.slice(0, COUNT).forEach((a, i) => { robots[i].built = !!a; });
    if (typeof data.preview === 'boolean') preview = data.preview;
    robots.forEach(e => {
      e.working = !!e.built || preview;
      e.r.look(e.working, false);
    });
    dirtyScreens = true;
    dirty = true;
    kick();
  }

  // ---- size and camera
  const target = { x: 0, y: 0.95, z: -0.5 };
  function resize() {
    const w = Math.max(1, host.clientWidth), h = Math.max(1, host.clientHeight);
    renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    renderer.setSize(w, h, false);
    camera.aspect = w / h;
    const vh = 2 * Math.tan((camera.fov * Math.PI) / 360);
    const d = Math.max(10.4 / (vh * camera.aspect), 8.7 / vh);
    const el = 0.68; // about 39 degrees above the floor
    camera.position.set(target.x, target.y + d * Math.sin(el), target.z + d * Math.cos(el));
    camera.lookAt(target.x, target.y, target.z);
    camera.updateProjectionMatrix();
    dirty = true;
  }

  // ---- drag to look around
  let yaw = 0, yawTarget = 0, dragStart = null;
  canvas.style.touchAction = 'pan-y';
  canvas.addEventListener('pointerdown', e => {
    dragStart = { x: e.clientX, yaw: yawTarget };
    try { canvas.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
  });
  canvas.addEventListener('pointermove', e => {
    if (!dragStart) return;
    yawTarget = clamp(dragStart.yaw + (e.clientX - dragStart.x) * 0.006, -0.6, 0.6);
    kick();
  });
  const release = () => { dragStart = null; yawTarget = 0; kick(); };
  canvas.addEventListener('pointerup', release);
  canvas.addEventListener('pointercancel', release);

  // ---- animation
  let raf = 0, dirty = true, dirtyScreens = true, visible = true, last = 0, born = 0, lastDraw = 0, lastScreens = -1;
  const mix = (a, b, k) => a + (b - a) * k;

  function drawScreens(t) {
    for (let i = 1; i < COUNT; i++) {
      const e = robots[i], sc = screens[i];
      drawScreen(e.r.role.key, e.r.role.accent, sc.canvas.g, reduced ? 3 : t, e.working);
      sc.canvas.tex.needsUpdate = true;
    }
  }

  function animate(t, dt) {
    const k = 1 - Math.exp(-dt * 9);
    yaw += (yawTarget - yaw) * k;
    const grow = reduced ? 1 : easeOut((t - born) / 1.4);
    world.rotation.y = yaw + (reduced ? 0 : Math.sin(t * 0.25) * 0.06);
    if (dirtyScreens || (!reduced && t - lastScreens > 0.16)) {
      drawScreens(t);
      lastScreens = t;
      dirtyScreens = false;
    }
    robots.forEach((e, i) => {
      const r = e.r, g = r.group;
      const pop = reduced ? 1 : easeOut((t - born - 0.2 - i * 0.12) / 0.7);
      g.scale.setScalar(Math.max(0.001, pop) * e.base);
      const T = reduced ? 0 : t;
      if (i === 0) {
        // The manager: on a call when she is at work, otherwise standing and looking around.
        const call = e.working ? 1 : 0;
        r.armR.shoulder.rotation.z = mix(0.12, 2.3, call);
        r.armR.shoulder.rotation.x = mix(0, -0.35, call);
        r.armR.elbow.rotation.z = mix(0, 1.5, call);
        r.armL.shoulder.rotation.z = -0.12 - call * 0.35 + (reduced ? 0 : Math.sin(T * 2.2) * 0.06 * call);
        r.armL.elbow.rotation.x = -call * 0.9;
        r.head.rotation.y = reduced ? -0.2 : Math.sin(T * 0.5) * (0.35 - 0.15 * call) + (call ? -0.25 : 0);
        r.head.rotation.z = call ? 0.1 : 0;
        r.head.rotation.x = reduced ? 0 : Math.sin(T * 1.7) * 0.04;
        g.rotation.y = -0.45 + (reduced ? 0 : Math.sin(T * 0.4) * (0.25 * call + 0.05));
        g.position.y = (1 - pop) * -0.8 + (reduced ? 0 : Math.abs(Math.sin(T * 0.8)) * 0.008);
        e.phone.visible = !!call;
        return;
      }
      // Seated agents: type when at work; sit still with a small "z" when not.
      let sw = 0;
      if (!reduced && e.working) {
        const ph = ((t + e.phase * 1.3) % 15) / 15;
        sw = ph < 0.07 ? smooth(ph / 0.07) : ph < 0.17 ? 1 : ph < 0.24 ? 1 - smooth((ph - 0.17) / 0.07) : 0;
      }
      g.rotation.y = Math.PI + sw * (i % 2 ? 2.6 : -2.6) * 0.5 + (reduced ? 0 : Math.sin(T * 0.7 + e.phase) * 0.04);
      const type = e.working ? 1 - sw : 0;
      const tap = reduced ? 0 : Math.sin(T * 13 + e.phase) * 0.09 * type;
      const tap2 = reduced ? 0 : Math.sin(T * 11 + e.phase + 1.6) * 0.09 * type;
      r.armL.shoulder.rotation.x = mix(-0.3, -0.8, type);
      r.armR.shoulder.rotation.x = mix(-0.3, -0.8, type);
      r.armL.shoulder.rotation.z = -0.12 * (1 - type) - 0.08 * type;
      r.armR.shoulder.rotation.z = 0.12 * (1 - type) + 0.08 * type;
      r.armL.elbow.rotation.x = mix(-1.2, -0.95, type) + tap;
      r.armR.elbow.rotation.x = mix(-1.2, -0.95, type) + tap2;
      const nod = e.working ? (reduced ? 0.1 : Math.sin(T * 1.9 + e.phase) * 0.05 + 0.08) : 0.42;
      r.head.rotation.x = nod * (1 - sw) + (e.working ? 0 : 0);
      r.head.rotation.y = e.working ? (reduced ? 0 : Math.sin(T * 0.8 + e.phase) * 0.18 * (1 - sw)) : 0;
      g.position.y = (1 - pop) * -0.8;
      // z sprite
      const z = e.zs;
      if (!e.working && !reduced) {
        const c = ((T * 0.35 + e.phase) % 1);
        z.position.set(e.x + 0.18, 1.1 + c * 0.5, e.z - 0.1);
        z.material.opacity = Math.sin(c * Math.PI) * 0.9 * pop;
        z.scale.setScalar(0.18 + c * 0.2);
      } else if (!e.working && reduced) {
        z.position.set(e.x + 0.2, 1.3, e.z - 0.1);
        z.material.opacity = 0.9;
        z.scale.setScalar(0.3);
      } else {
        z.material.opacity = 0;
      }
    });
    lampLight.intensity = 14 + (reduced ? 0 : Math.sin(t * 1.1) * 0.6);
    return !reduced || Math.abs(yaw - yawTarget) > 0.002 || grow < 1;
  }

  function frame(now) {
    raf = 0;
    if (!born) born = now / 1000;
    // about 30 frames a second is plenty and keeps phones cool
    if (last && now - last < 30 && !dirty) { raf = requestAnimationFrame(frame); return; }
    const dt = Math.min(0.06, last ? (now - last) / 1000 : 0.016);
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
  canvas.addEventListener('webglcontextlost', e => e.preventDefault());
  canvas.addEventListener('webglcontextrestored', () => { dirty = true; dirtyScreens = true; kick(); });

  robots.forEach(e => e.r.look(false, false));
  resize();
  kick();
  return { update, canvas };
}

let instance = null;
let pending = null;

window.ReelworksOffice = {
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
window.dispatchEvent(new Event('reelworksoffice'));
