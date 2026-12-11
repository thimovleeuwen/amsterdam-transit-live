/**
 * Procedural low-poly 3D models (three.js). Units are metres; the model faces north (-Z),
 * Y is up. Real-world sizes: a city bus is ~12 m long, a low-floor city tram ~30 m, a GVB IJ ferry ~35 m.
 */
import * as THREE from 'three';

export interface Livery {
  body: string;
  stripe: string;
}

/** Bus liveries per operator (approximate, for recognisability). */
export const BUS_LIVERIES: Record<string, Livery> = {
  GVB: { body: '#ffffff', stripe: '#0a4aa6' },
  MEERPLUS: { body: '#d0202e', stripe: '#8c1520' }, // R-net red
  ALLGO: { body: '#d0202e', stripe: '#8c1520' },
  CXX: { body: '#eeeeee', stripe: '#c8102e' },
  EBS: { body: '#f2f2f2', stripe: '#1c8c4a' },
  ARR: { body: '#e7eef3', stripe: '#00a9c6' },
  QBUZZ: { body: '#ffffff', stripe: '#e6007e' },
  TRANSDEV: { body: '#ffffff', stripe: '#e4322b' },
};
const DEFAULT_LIVERY: Livery = { body: '#f4f4f4', stripe: '#5b6573' };

const materialCache = new Map<string, THREE.MeshStandardMaterial>();
function mat(color: string, opts: { metalness?: number; roughness?: number; emissive?: string } = {}): THREE.MeshStandardMaterial {
  const key = `${color}|${opts.metalness ?? 0}|${opts.roughness ?? 0.6}|${opts.emissive ?? ''}`;
  let m = materialCache.get(key);
  if (!m) {
    m = new THREE.MeshStandardMaterial({ color, metalness: opts.metalness ?? 0.1, roughness: opts.roughness ?? 0.6 });
    if (opts.emissive) {
      m.emissive = new THREE.Color(opts.emissive);
      m.emissiveIntensity = 0.6;
    }
    materialCache.set(key, m);
  }
  return m;
}

function box(w: number, h: number, l: number, material: THREE.Material, x = 0, y = 0, z = 0): THREE.Mesh {
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(w, h, l), material);
  mesh.position.set(x, y, z);
  return mesh;
}

const GLASS = '#1d2a3a';

function buildBus(livery: Livery): THREE.Group {
  const g = new THREE.Group();
  const L = 12, W = 2.55, H = 3.0, floor = 0.35;
  const body = mat(livery.body, { roughness: 0.45 });
  const glass = mat(GLASS, { metalness: 0.4, roughness: 0.2 });
  const stripe = mat(livery.stripe);

  // Lower body + upper body
  g.add(box(W, 1.15, L, body, 0, floor + 0.575, 0));
  g.add(box(W - 0.02, 1.25, L - 0.5, body, 0, floor + 1.15 + 0.625, 0.15));
  // Side window band (slightly proud of the body so it reads as glass)
  g.add(box(W + 0.04, 1.05, L - 2.2, glass, 0, floor + 1.15 + 0.62, 0.7));
  // Windscreen (front = -Z)
  g.add(box(W - 0.2, 1.7, 0.08, glass, 0, floor + 1.55, -L / 2 - 0.01));
  // Destination display
  g.add(box(W - 0.5, 0.28, 0.1, mat('#ffb000', { emissive: '#ffb000' }), 0, floor + 2.55, -L / 2 - 0.02));
  // Livery stripe
  g.add(box(W + 0.05, 0.28, L - 0.2, stripe, 0, floor + 0.95, 0));
  // Roof + roof units (A/C, batteries)
  g.add(box(W - 0.1, 0.12, L - 0.6, mat('#dfe3e8'), 0, floor + H - 0.04, 0.15));
  g.add(box(1.6, 0.35, 3.2, mat('#c9cfd6'), 0, floor + H + 0.15, 1.2));
  // Headlights / taillights
  const head = mat('#fffbe6', { emissive: '#fff4c2' });
  const tail = mat('#e0211b', { emissive: '#e0211b' });
  g.add(box(0.4, 0.15, 0.06, head, -0.85, floor + 0.55, -L / 2 - 0.02));
  g.add(box(0.4, 0.15, 0.06, head, 0.85, floor + 0.55, -L / 2 - 0.02));
  g.add(box(0.25, 0.4, 0.06, tail, -1.05, floor + 0.8, L / 2 + 0.02));
  g.add(box(0.25, 0.4, 0.06, tail, 1.05, floor + 0.8, L / 2 + 0.02));
  // Wheels
  const wheelGeo = new THREE.CylinderGeometry(0.5, 0.5, 0.35, 16);
  wheelGeo.rotateZ(Math.PI / 2);
  const tyre = mat('#1b1b1b', { roughness: 0.9 });
  for (const z of [-L / 2 + 2.6, L / 2 - 3.2]) {
    for (const x of [-W / 2 + 0.12, W / 2 - 0.12]) {
      const w = new THREE.Mesh(wheelGeo, tyre);
      w.position.set(x, 0.5, z);
      g.add(w);
    }
  }
  return g;
}

function buildFerry(): THREE.Group {
  const g = new THREE.Group();
  const L = 35, W = 11;
  // Double-ended hull outline (top view), extruded upwards.
  const s = new THREE.Shape();
  s.moveTo(0, -L / 2);
  s.quadraticCurveTo(W / 2, -L / 2 + 2, W / 2, -L / 2 + 7);
  s.lineTo(W / 2, L / 2 - 7);
  s.quadraticCurveTo(W / 2, L / 2 - 2, 0, L / 2);
  s.quadraticCurveTo(-W / 2, L / 2 - 2, -W / 2, L / 2 - 7);
  s.lineTo(-W / 2, -L / 2 + 7);
  s.quadraticCurveTo(-W / 2, -L / 2 + 2, 0, -L / 2);
  const extrude = (depth: number) => {
    const geo = new THREE.ExtrudeGeometry(s, { depth, bevelEnabled: false, curveSegments: 10 });
    // Shape is in XY; turn it so it lies in XZ and extrudes along +Y.
    // (The hull is symmetric fore/aft, so the resulting Z orientation doesn't matter.)
    geo.rotateX(-Math.PI / 2);
    return geo;
  };
  const hull = new THREE.Mesh(extrude(1.6), mat('#0a3a82', { roughness: 0.5 }));
  hull.position.y = -0.6;
  g.add(hull);
  // Waterline stripe
  const band = new THREE.Mesh(extrude(0.25), mat('#ffffff'));
  band.position.y = 0.75;
  band.scale.set(1.01, 1, 1.005);
  g.add(band);
  // Car/bike deck
  const deck = new THREE.Mesh(extrude(0.15), mat('#5a6470', { roughness: 0.9 }));
  deck.position.y = 1.0;
  deck.scale.set(0.96, 1, 0.97);
  g.add(deck);
  // Side cabins with windows
  const white = mat('#ffffff', { roughness: 0.4 });
  const glass = mat(GLASS, { metalness: 0.4, roughness: 0.2 });
  for (const x of [-W / 2 + 1.3, W / 2 - 1.3]) {
    g.add(box(2.2, 2.4, 18, white, x, 2.35, 0));
    g.add(box(2.24, 0.9, 16, glass, x, 2.7, 0));
  }
  // Bridge (wheelhouse) spanning the deck, on a gantry
  g.add(box(W - 1, 0.5, 3.2, white, 0, 3.8, 0));
  g.add(box(4.2, 2.0, 3.6, white, 0, 5.05, 0));
  g.add(box(4.25, 0.9, 3.65, glass, 0, 5.3, 0));
  g.add(box(4.4, 0.15, 3.9, mat('#0a4aa6'), 0, 6.1, 0));
  // Mast + navigation lights
  g.add(box(0.15, 2.2, 0.15, mat('#dddddd'), 0, 7.2, 0));
  g.add(box(0.3, 0.3, 0.3, mat('#ffffff', { emissive: '#fffbe0' }), 0, 8.4, 0));
  g.add(box(0.3, 0.3, 0.3, mat('#22c55e', { emissive: '#22c55e' }), W / 2 - 0.5, 3.9, -1.4));
  g.add(box(0.3, 0.3, 0.3, mat('#ef4444', { emissive: '#ef4444' }), -W / 2 + 0.5, 3.9, -1.4));
  // Railings along the open deck ends
  const rail = mat('#e5e7eb');
  for (const z of [-L / 2 + 6, L / 2 - 6]) g.add(box(W - 2.5, 1.0, 0.1, rail, 0, 1.6, z));
  return g;
}

/** Five-section articulated low-floor tram (~30 m), with pantograph and bogies. */
function buildTram(): THREE.Group {
  const g = new THREE.Group();
  const W = 2.4, floor = 0.35, H = 2.95;
  const sections = 5, gap = 0.3, secL = 5.75;
  const L = sections * secL + (sections - 1) * gap;
  const body = mat('#f7f7f5', { roughness: 0.4 });
  const skirt = mat('#2f3742', { roughness: 0.7 });
  const stripe = mat('#0a4aa6');
  const glass = mat(GLASS, { metalness: 0.4, roughness: 0.2 });
  const bellows = mat('#1f2429', { roughness: 0.9 });
  const roofGrey = mat('#c9cfd6');
  for (let i = 0; i < sections; i++) {
    const z = -L / 2 + secL / 2 + i * (secL + gap);
    g.add(box(W, 0.55, secL, skirt, 0, floor + 0.275, z));
    g.add(box(W, H - 0.55, secL, body, 0, floor + 0.55 + (H - 0.55) / 2, z));
    g.add(box(W + 0.04, 1.2, secL - 0.6, glass, 0, floor + 1.65, z));
    g.add(box(W + 0.05, 0.16, secL, stripe, 0, floor + 0.78, z));
    g.add(box(W - 0.3, 0.3, secL - 1, roofGrey, 0, floor + H + 0.15, z));
    if (i < sections - 1) g.add(box(W - 0.25, H - 0.4, gap + 0.02, bellows, 0, floor + H / 2 + 0.1, z + secL / 2 + gap / 2));
    if (i % 2 === 0) {
      // bogie
      g.add(box(W - 0.4, 0.45, 2.2, mat('#1b1b1b', { roughness: 0.9 }), 0, 0.3, z));
    }
  }
  // Rounded-ish noses: tapered windscreen blocks at both ends (bidirectional look, cab at -Z)
  for (const dir of [-1, 1]) {
    const zEnd = dir * (L / 2 + 0.35);
    g.add(box(W - 0.2, H - 0.3, 0.7, body, 0, floor + (H - 0.3) / 2 + 0.15, zEnd));
    g.add(box(W - 0.4, 1.5, 0.08, glass, 0, floor + 1.75, zEnd + dir * 0.36));
  }
  // Destination display + lights at the front (-Z), tail lights at the back
  const front = -L / 2 - 0.72;
  g.add(box(W - 0.8, 0.26, 0.06, mat('#ffb000', { emissive: '#ffb000' }), 0, floor + 2.7, front));
  const head = mat('#fffbe6', { emissive: '#fff4c2' });
  const tail = mat('#e0211b', { emissive: '#e0211b' });
  g.add(box(0.35, 0.15, 0.06, head, -0.8, floor + 0.7, front));
  g.add(box(0.35, 0.15, 0.06, head, 0.8, floor + 0.7, front));
  g.add(box(0.3, 0.2, 0.06, tail, -0.8, floor + 0.7, -front));
  g.add(box(0.3, 0.2, 0.06, tail, 0.8, floor + 0.7, -front));
  // Pantograph on the middle section: a thin diamond frame with a contact bar
  const panto = mat('#3a3f45', { metalness: 0.6, roughness: 0.4 });
  const top = floor + H + 0.3;
  const arm1 = box(0.08, 0.08, 1.9, panto, 0, top + 0.55, -0.45);
  arm1.rotation.x = 0.6;
  const arm2 = box(0.08, 0.08, 1.9, panto, 0, top + 0.55, 0.45);
  arm2.rotation.x = -0.6;
  g.add(arm1, arm2, box(1.6, 0.08, 0.12, panto, 0, top + 1.1, 0));
  return g;
}

const prototypes = new Map<string, THREE.Group>();

/** A new instance of a bus, tram or ferry model (geometries and materials are shared). */
export function createVehicleModel(kind: 'bus' | 'tram' | 'ferry', operator: string): THREE.Group {
  const key = kind === 'bus' ? `bus:${BUS_LIVERIES[operator] ? operator : 'default'}` : kind;
  let proto = prototypes.get(key);
  if (!proto) {
    proto = kind === 'ferry' ? buildFerry() : kind === 'tram' ? buildTram() : buildBus(BUS_LIVERIES[operator] ?? DEFAULT_LIVERY);
    prototypes.set(key, proto);
  }
  return proto.clone();
}

/** Ground ring shown under the selected vehicle. */
export function createSelectionRing(): THREE.Mesh {
  const geo = new THREE.RingGeometry(0.85, 1, 48);
  geo.rotateX(-Math.PI / 2);
  const material = new THREE.MeshBasicMaterial({ color: '#ffb000', transparent: true, opacity: 0.95, side: THREE.DoubleSide, depthWrite: false });
  const ring = new THREE.Mesh(geo, material);
  ring.renderOrder = 10;
  return ring;
}
