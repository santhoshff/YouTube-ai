/* The Reelworks agent robot, shared by the factory view and the office view.
   One original design: a round white head with a dark visor, a bean body in the agent's colour,
   little arms and legs, and one gadget per job so you can tell them apart at a glance
   (headset, monocle, camera, headphones, beret, signal bars, parcel pack).
   It can stand or sit. The scenes move the joints; this file only builds the figure. */
import {
  Color, Group, Mesh, SphereGeometry, CapsuleGeometry, CylinderGeometry, BoxGeometry, TorusGeometry, ConeGeometry,
  MeshStandardMaterial
} from 'three';

export const ROLES = [
  { key: 'manager', name: 'Manager', accent: 0xe85d8a },
  { key: 'research', name: 'Research', accent: 0x3b82f6 },
  { key: 'source', name: 'Source video', accent: 0x8b5cf6 },
  { key: 'editor', name: 'Editor', accent: 0xf59e0b },
  { key: 'thumb', name: 'Thumbnail and title', accent: 0x14b8a6 },
  { key: 'seo', name: 'SEO', accent: 0x22c55e },
  { key: 'uploader', name: 'Uploader', accent: 0xf97316 }
];

export const HIP_STAND = 0.64;  // how high the hips are when standing
export const HIP_SIT = 0.36;    // and when seated with the feet on the floor

const EYE_ON = 0x62f0d0;
const EYE_OFF = 0x55607a;
const LAMP_ON = 0x1da463;

const tint = new Color();
const std = (color, rough, metal) => new MeshStandardMaterial({ color, roughness: rough, metalness: metal || 0 });

/* A capsule whose top end sits at the joint, hanging down. */
function limb(len, r, mat) {
  const m = new Mesh(new CapsuleGeometry(r, len, 6, 14), mat);
  m.position.y = -(len / 2 + r);
  return m;
}

export function createRobot(index) {
  const role = ROLES[index % ROLES.length];
  const bodyMat = std(0xaab3c4, 0.45, 0.05);
  const accentMat = std(role.accent, 0.4, 0.05);
  const headMat = std(0xf4f6fa, 0.3, 0.02);
  const visorMat = std(0x0e1522, 0.15, 0.2);
  const eyeMat = new MeshStandardMaterial({ color: 0x1a1a1a, emissive: EYE_OFF, emissiveIntensity: 0.6, roughness: 0.3 });
  const lampMat = new MeshStandardMaterial({ color: 0x1a1a1a, emissive: EYE_OFF, emissiveIntensity: 0.6, roughness: 0.3 });

  const group = new Group();
  const hips = new Group();
  group.add(hips);

  // torso
  const torso = new Mesh(new CapsuleGeometry(0.3, 0.24, 8, 24), bodyMat);
  torso.position.y = 0.36;
  const belly = new Mesh(new SphereGeometry(0.075, 16, 12), lampMat);
  belly.position.set(0, 0.36, 0.3);
  belly.scale.set(1, 1, 0.5);
  const neck = new Mesh(new CylinderGeometry(0.11, 0.13, 0.12, 14), accentMat);
  neck.position.y = 0.8;
  hips.add(torso, belly, neck);

  // head
  const head = new Group();
  head.position.y = 1.06;
  const skull = new Mesh(new SphereGeometry(0.34, 36, 26), headMat);
  skull.scale.set(1, 0.94, 1);
  const visor = new Mesh(new SphereGeometry(0.3, 28, 20), visorMat);
  visor.scale.set(0.84, 0.52, 0.55);
  visor.position.set(0, 0.02, 0.23);
  const eyeL = new Mesh(new SphereGeometry(0.052, 16, 12), eyeMat);
  const eyeR = eyeL.clone();
  eyeL.position.set(-0.1, 0.03, 0.405);
  eyeR.position.set(0.1, 0.03, 0.405);
  const earL = new Mesh(new CylinderGeometry(0.095, 0.095, 0.08, 20), accentMat);
  earL.rotation.z = Math.PI / 2;
  earL.position.set(-0.335, 0, 0);
  const earR = earL.clone();
  earR.position.x = 0.335;
  head.add(skull, visor, eyeL, eyeR, earL, earR);
  hips.add(head);

  // arms: shoulder joint, then an elbow joint
  function arm(side) {
    const shoulder = new Group();
    shoulder.position.set(side * 0.4, 0.52, 0);
    const cap = new Mesh(new SphereGeometry(0.1, 16, 12), accentMat);
    const upper = limb(0.13, 0.07, bodyMat);
    const elbow = new Group();
    elbow.position.y = -0.27;
    const fore = limb(0.13, 0.065, bodyMat);
    const hand = new Mesh(new SphereGeometry(0.085, 16, 12), headMat);
    hand.position.y = -0.3;
    elbow.add(fore, hand);
    shoulder.add(cap, upper, elbow);
    hips.add(shoulder);
    return { shoulder, elbow, hand };
  }
  const armL = arm(-1);
  const armR = arm(1);

  // legs: hip joint, then a knee joint
  function leg(side) {
    const hip = new Group();
    hip.position.set(side * 0.15, 0, 0);
    const thigh = limb(0.12, 0.08, bodyMat);
    const knee = new Group();
    knee.position.y = -0.28;
    const shin = limb(0.12, 0.075, bodyMat);
    const foot = new Mesh(new SphereGeometry(0.12, 16, 12), accentMat);
    foot.scale.set(1, 0.55, 1.5);
    foot.position.set(0, -0.3, 0.06);
    knee.add(shin, foot);
    hip.add(thigh, knee);
    hips.add(hip);
    return { hip, knee };
  }
  const legL = leg(-1);
  const legR = leg(1);

  // one gadget per job
  const gadget = new Group();
  const glass = new MeshStandardMaterial({ color: 0x9cc7ff, roughness: 0.1, transparent: true, opacity: 0.35 });
  if (role.key === 'manager') {
    const band = new Mesh(new TorusGeometry(0.37, 0.022, 10, 36, Math.PI), accentMat);
    const boom = new Mesh(new CylinderGeometry(0.012, 0.012, 0.3, 8), accentMat);
    boom.position.set(-0.3, -0.13, 0.12);
    boom.rotation.set(0.5, 0, 0.9);
    const mic = new Mesh(new SphereGeometry(0.035, 12, 10), accentMat);
    mic.position.set(-0.21, -0.25, 0.26);
    gadget.add(band, boom, mic);
    head.add(gadget);
  } else if (role.key === 'research') {
    const ring = new Mesh(new TorusGeometry(0.105, 0.02, 10, 28), accentMat);
    ring.position.set(0.1, 0.03, 0.43);
    const lens = new Mesh(new CylinderGeometry(0.1, 0.1, 0.01, 24), glass);
    lens.rotation.x = Math.PI / 2;
    lens.position.set(0.1, 0.03, 0.43);
    const handle = new Mesh(new CylinderGeometry(0.014, 0.014, 0.18, 8), accentMat);
    handle.position.set(0.17, -0.1, 0.43);
    handle.rotation.z = -0.6;
    gadget.add(ring, lens, handle);
    head.add(gadget);
  } else if (role.key === 'source') {
    const cam = new Mesh(new BoxGeometry(0.3, 0.17, 0.22), accentMat);
    cam.position.set(0, 0.4, 0.02);
    const lensTube = new Mesh(new CylinderGeometry(0.06, 0.07, 0.14, 18), visorMat);
    lensTube.rotation.x = Math.PI / 2;
    lensTube.position.set(0, 0.4, 0.17);
    const rec = new Mesh(new SphereGeometry(0.025, 10, 8), new MeshStandardMaterial({ color: 0xcf3a2f, emissive: 0xcf3a2f, emissiveIntensity: 0.8 }));
    rec.position.set(0.1, 0.47, 0.1);
    gadget.add(cam, lensTube, rec);
    head.add(gadget);
  } else if (role.key === 'editor') {
    const band = new Mesh(new TorusGeometry(0.385, 0.026, 10, 36, Math.PI), accentMat);
    const cupL = new Mesh(new CylinderGeometry(0.14, 0.14, 0.1, 24), accentMat);
    cupL.rotation.z = Math.PI / 2;
    cupL.position.set(-0.375, 0, 0);
    const cupR = cupL.clone();
    cupR.position.x = 0.375;
    gadget.add(band, cupL, cupR);
    head.add(gadget);
  } else if (role.key === 'thumb') {
    const beret = new Mesh(new SphereGeometry(0.3, 24, 16), accentMat);
    beret.scale.set(1.1, 0.32, 1.1);
    beret.position.set(0.04, 0.3, 0);
    beret.rotation.z = -0.18;
    const nub = new Mesh(new CylinderGeometry(0.018, 0.018, 0.06, 8), accentMat);
    nub.position.set(0.06, 0.41, 0);
    gadget.add(beret, nub);
    head.add(gadget);
  } else if (role.key === 'seo') {
    [0.1, 0.17, 0.25].forEach((h, i) => {
      const bar = new Mesh(new BoxGeometry(0.06, h, 0.06), accentMat);
      bar.position.set((i - 1) * 0.1, 0.33 + h / 2, 0);
      gadget.add(bar);
    });
    head.add(gadget);
  } else {
    const box = new Mesh(new BoxGeometry(0.5, 0.52, 0.2), accentMat);
    box.position.set(0, 0.4, -0.38);
    const tape = new Mesh(new BoxGeometry(0.08, 0.53, 0.205), headMat);
    tape.position.set(0, 0.4, -0.38);
    const arrow = new Mesh(new ConeGeometry(0.09, 0.16, 16), headMat);
    arrow.position.set(0, 0.76, -0.38);
    gadget.add(box, tape, arrow);
    hips.add(gadget);
  }

  const robot = {
    group, hips, head, armL, armR, legL, legR, eyeMat, lampMat, bodyMat, accentMat, headMat, visorMat, role,
    ready: false, dark: false
  };

  /* Awake robots show their colour and a green belly lamp; the rest are grey and dim. */
  robot.look = function (ready, dark) {
    robot.ready = !!ready;
    robot.dark = !!dark;
    // awake robots wear their job colour; resting ones are plain grey
    if (ready) bodyMat.color.set(role.accent).lerp(tint.set(dark ? 0x6c7aa0 : 0xffffff), dark ? 0.45 : 0.4);
    else bodyMat.color.setHex(dark ? 0x3d4a66 : 0xaab3c4);
    accentMat.color.setHex(ready ? role.accent : (dark ? 0x56658a : 0x8d97ab));
    headMat.color.setHex(dark ? 0xc9d4e8 : 0xf4f6fa);
    eyeMat.emissive.setHex(ready ? EYE_ON : EYE_OFF);
    eyeMat.emissiveIntensity = ready ? 1.4 : 0.35;
    lampMat.emissive.setHex(ready ? LAMP_ON : EYE_OFF);
    lampMat.emissiveIntensity = ready ? 1.5 : 0.3;
  };

  /* 'stand' or 'sit'. Limbs go to a neutral pose; the scene adds motion on top. */
  robot.pose = function (mode) {
    const sit = mode === 'sit';
    hips.position.y = sit ? HIP_SIT : HIP_STAND;
    [legL, legR].forEach(l => {
      l.hip.rotation.set(sit ? -Math.PI / 2 : 0, 0, 0);
      l.knee.rotation.set(sit ? Math.PI / 2 : 0, 0, 0);
    });
    [armL, armR].forEach((a, i) => {
      a.shoulder.rotation.set(0, 0, (i === 0 ? -1 : 1) * 0.12);
      a.elbow.rotation.set(0, 0, 0);
    });
  };

  robot.pose('stand');
  robot.look(false, false);
  return robot;
}
