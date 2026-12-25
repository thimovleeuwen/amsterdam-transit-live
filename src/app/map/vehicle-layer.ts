/**
 * MapLibre custom layer that draws every vehicle as a 3D three.js model and moves it in real
 * time: along its predicted street path when the server provides one (live buses and timetable
 * ferries), otherwise by easing between position updates.
 *
 * Local scene frame (metres, origin at central Amsterdam): +X east, +Y up, +Z south.
 */
import * as maplibregl from 'maplibre-gl';
import { type CustomLayerInterface, type CustomRenderMethodInput, type Map as MlMap } from 'maplibre-gl';
import * as THREE from 'three';
import { Vehicle, VehicleKind } from '../models/vehicle';
import { createSelectionRing, createVehicleModel } from './models';

const ORIGIN: [number, number] = [4.9, 52.37];

interface Track {
  vehicle: Vehicle;
  obj: THREE.Group;
  from: { x: number; z: number; heading: number };
  to: { x: number; z: number; heading: number };
  /** Current animated values. */
  x: number;
  z: number;
  heading: number;
  t0: number;
  duration: number;
  /** Predicted path in local metres + epoch seconds (null = ease between fixes). */
  path: { x: Float64Array; z: Float64Array; t: Float64Array } | null;
  /** Offset blended out after a new prediction, so corrections glide instead of jumping. */
  corr: { dx: number; dz: number; t0: number };
  /** Heading the model turns towards. */
  targetHeading: number;
}

/** How long a correction between old and new predictions takes to blend out. */
const CORRECTION_MS = 2500;
/** Bigger differences than this are teleports (e.g. the first fix of a new trip): snap. */
const SNAP_METERS = 400;

const shortestAngle = (from: number, to: number) => ((((to - from) % 360) + 540) % 360) - 180;

/** Compass heading of a path segment (first one with real length from index i). */
function segHeading(path: { x: Float64Array; z: Float64Array }, i: number): number | null {
  for (let j = i; j < path.x.length - 1; j++) {
    const dx = path.x[j + 1] - path.x[j], dz = path.z[j + 1] - path.z[j];
    if (Math.hypot(dx, dz) > 0.5) return (Math.atan2(dx, -dz) * 180) / Math.PI;
  }
  return null;
}

export class VehicleLayer implements CustomLayerInterface {
  readonly id = 'vehicles-3d';
  readonly type = 'custom' as const;
  readonly renderingMode = '3d' as const;

  private map!: MlMap;
  private renderer!: THREE.WebGLRenderer;
  private readonly scene = new THREE.Scene();
  private readonly camera = new THREE.Camera();
  private readonly origin = maplibregl.MercatorCoordinate.fromLngLat(ORIGIN, 0);
  private readonly unit = this.origin.meterInMercatorCoordinateUnits();
  private readonly tracks = new Map<string, Track>();
  private readonly ring = createSelectionRing();
  private selectedId: string | null = null;
  /** Server clock minus browser clock, in ms (paths are timed in server time). */
  private clockOffsetMs = 0;
  private lastFrame = performance.now();

  setClockOffset(ms: number): void {
    this.clockOffsetMs = ms;
  }

  private serverNowSec(): number {
    return (Date.now() + this.clockOffsetMs) / 1000;
  }

  onAdd(map: MlMap, gl: WebGL2RenderingContext): void {
    this.map = map;
    this.renderer = new THREE.WebGLRenderer({ canvas: map.getCanvas(), context: gl, antialias: true });
    this.renderer.autoClear = false;
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;

    this.scene.add(new THREE.HemisphereLight('#ffffff', '#8d9aa8', 2.2));
    const sun = new THREE.DirectionalLight('#ffffff', 2.0);
    sun.position.set(-60, 120, -40); // from the south-west, high
    this.scene.add(sun);
    this.ring.visible = false;
    this.scene.add(this.ring);
  }

  // ---------------------------------------------------------------- data

  private toLocal(lon: number, lat: number): { x: number; z: number } {
    const m = maplibregl.MercatorCoordinate.fromLngLat([lon, lat], 0);
    return { x: (m.x - this.origin.x) / this.unit, z: (m.y - this.origin.y) / this.unit };
  }

  private toLngLat(x: number, z: number): [number, number] {
    const m = new maplibregl.MercatorCoordinate(this.origin.x + x * this.unit, this.origin.y + z * this.unit, 0);
    const ll = m.toLngLat();
    return [ll.lng, ll.lat];
  }

  private localPath(v: Vehicle): Track['path'] {
    if (!v.path || v.path.length < 2) return null;
    const n = v.path.length;
    const x = new Float64Array(n), z = new Float64Array(n), t = new Float64Array(n);
    v.path.forEach(([lon, lat, time], i) => {
      const p = this.toLocal(lon, lat);
      x[i] = p.x; z[i] = p.z; t[i] = time;
    });
    return { x, z, t };
  }

  /** Position (and heading, if moving) on a path at a time; clamps to its ends. */
  private onPath(path: NonNullable<Track['path']>, time: number): { x: number; z: number; heading: number | null } {
    const { x, z, t } = path;
    const n = t.length;
    if (time <= t[0]) return { x: x[0], z: z[0], heading: segHeading(path, 0) };
    if (time >= t[n - 1]) return { x: x[n - 1], z: z[n - 1], heading: null };
    let lo = 0, hi = n - 1;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (t[mid] <= time) lo = mid; else hi = mid;
    }
    const f = t[hi] > t[lo] ? (time - t[lo]) / (t[hi] - t[lo]) : 1;
    const moving = Math.hypot(x[hi] - x[lo], z[hi] - z[lo]) > 0.5;
    return { x: x[lo] + (x[hi] - x[lo]) * f, z: z[lo] + (z[hi] - z[lo]) * f, heading: moving ? segHeading(path, lo) : null };
  }

  setVehicles(vehicles: Vehicle[]): void {
    const now = performance.now();
    const serverNow = this.serverNowSec();
    const seen = new Set<string>();
    for (const v of vehicles) {
      seen.add(v.id);
      const path = this.localPath(v);
      const p = path ? this.onPath(path, serverNow) : { ...this.toLocal(v.lon, v.lat), heading: null };
      const t = this.tracks.get(v.id);
      if (!t) {
        const obj = createVehicleModel(v.kind, v.operator);
        this.scene.add(obj);
        const heading = p.heading ?? v.bearing ?? 0;
        const start = { x: p.x, z: p.z, heading };
        this.tracks.set(v.id, {
          vehicle: v, obj, from: start, to: start, x: p.x, z: p.z, heading, t0: now, duration: 1,
          path, corr: { dx: 0, dz: 0, t0: now }, targetHeading: heading,
        });
        continue;
      }
      const dx = p.x - t.x, dz = p.z - t.z;
      const jump = Math.hypot(dx, dz);
      t.vehicle = v;
      if (path) {
        // Follow the new prediction, gliding out the difference from where the model is now.
        t.path = path;
        t.corr = jump > SNAP_METERS ? { dx: 0, dz: 0, t0: now } : { dx: -dx, dz: -dz, t0: now };
        continue;
      }
      // No path: ease to the new fix, facing the feed's bearing or the direction of travel.
      t.path = null;
      let heading = v.bearing ?? t.targetHeading;
      if (v.bearing == null && jump > 3) heading = (Math.atan2(dx, -dz) * 180) / Math.PI;
      t.from = { x: t.x, z: t.z, heading: t.heading };
      t.to = { x: p.x, z: p.z, heading: t.heading + shortestAngle(t.heading, heading) };
      t.t0 = now;
      t.duration = jump > 1500 ? 400 : 2500;
    }
    for (const [id, t] of this.tracks) {
      if (!seen.has(id)) { this.scene.remove(t.obj); this.tracks.delete(id); }
    }
  }

  setSelected(id: string | null): void {
    this.selectedId = id;
  }

  /** Current animated position of a vehicle. */
  positionOf(id: string): [number, number] | null {
    const t = this.tracks.get(id);
    return t ? this.toLngLat(t.x, t.z) : null;
  }

  /** Screen height in px of a vehicle's roof above its footprint (for label placement). */
  roofHeightPx(kind: VehicleKind, lat: number): number {
    const heightM = (kind === 'ferry' ? 8.5 : kind === 'tram' ? 3.6 : 3.4) * this.kindScale(kind);
    const metersPerPx = (40_075_016.686 * Math.cos((lat * Math.PI) / 180)) / (512 * Math.pow(2, this.map.getZoom()));
    return (heightM / metersPerPx) * Math.sin((this.map.getPitch() * Math.PI) / 180);
  }

  /** Visual exaggeration so vehicles stay visible when zoomed out (1 = real size). */
  sizeFactor(): number {
    const z = this.map.getZoom();
    return Math.min(14, Math.max(1, Math.pow(2, 16.2 - z)));
  }

  /** Exaggeration per vehicle type: long trams and ferries grow less, or they'd cover whole streets. */
  kindScale(kind: VehicleKind): number {
    const s = this.sizeFactor();
    return kind === 'ferry' ? Math.min(s, 5) : kind === 'tram' ? Math.min(s, 6) : s;
  }

  /** Vehicle nearest to a screen point, within `radius` px of its footprint or roof. */
  pick(point: { x: number; y: number }, radius = 22): string | null {
    let best: string | null = null;
    let bestD = radius;
    const s = this.sizeFactor();
    for (const [id, t] of this.tracks) {
      const ll = this.toLngLat(t.x, t.z);
      const p = this.map.project(ll);
      // Also test a point at roof height, since tall models stick up from their footprint.
      const pitchLift = this.roofHeightPx(t.vehicle.kind, ll[1]);
      for (const q of [p, { x: p.x, y: p.y - pitchLift }]) {
        const d = Math.hypot(q.x - point.x, q.y - point.y);
        if (d < bestD) { bestD = d; best = id; }
      }
    }
    return best;
  }

  /** Advance animations; returns true while anything is still moving. */
  private step(now: number): boolean {
    let moving = false;
    const s = this.sizeFactor();
    const serverNow = this.serverNowSec();
    const dt = Math.min(0.1, (now - this.lastFrame) / 1000);
    this.lastFrame = now;
    for (const t of this.tracks.values()) {
      if (t.path) {
        const p = this.onPath(t.path, serverNow);
        const c = Math.min(1, (now - t.corr.t0) / CORRECTION_MS);
        const keep = 1 - c * c * (3 - 2 * c); // smoothstep fade-out of the correction
        if (keep > 0) moving = true;
        t.x = p.x + t.corr.dx * keep;
        t.z = p.z + t.corr.dz * keep;
        if (p.heading != null) {
          let turn = shortestAngle(t.heading, p.heading);
          // The IJ ferries are double-ended: they sail back without turning around.
          if (t.vehicle.kind === 'ferry' && Math.abs(turn) > 90) turn -= Math.sign(turn) * 180;
          t.targetHeading = t.heading + turn;
        }
        // Turn smoothly at corners instead of snapping to each new street segment.
        t.heading += (t.targetHeading - t.heading) * Math.min(1, dt * 5);
        moving = true;
      } else {
        const raw = Math.min(1, (now - t.t0) / t.duration);
        const k = 1 - Math.pow(1 - raw, 3);
        if (raw < 1) moving = true;
        t.x = t.from.x + (t.to.x - t.from.x) * k;
        t.z = t.from.z + (t.to.z - t.from.z) * k;
        t.heading = t.from.heading + (t.to.heading - t.from.heading) * k;
        t.targetHeading = t.heading;
      }
      t.obj.position.set(t.x, t.vehicle.kind === 'ferry' ? 0 : 0.05 * s, t.z);
      t.obj.rotation.y = (-t.heading * Math.PI) / 180;
      const scale = this.kindScale(t.vehicle.kind);
      t.obj.scale.setScalar(scale);
      if (t.vehicle.kind === 'ferry') {
        // gentle bobbing on the IJ
        t.obj.position.y = Math.sin(now / 900 + t.x) * 0.15 * scale;
        t.obj.rotation.z = Math.sin(now / 1300 + t.z) * 0.015;
      }
    }
    const sel = this.selectedId ? this.tracks.get(this.selectedId) : undefined;
    this.ring.visible = !!sel;
    if (sel) {
      const r = (sel.vehicle.kind === 'ferry' ? 26 : sel.vehicle.kind === 'tram' ? 19 : 11) * this.kindScale(sel.vehicle.kind) * (1 + 0.08 * Math.sin(now / 250));
      this.ring.position.set(sel.x, 0.3, sel.z);
      this.ring.scale.setScalar(r);
    }
    return moving;
  }

  render(_gl: WebGL2RenderingContext, args: CustomRenderMethodInput): void {
    const now = performance.now();
    this.step(now);
    const projection = new THREE.Matrix4().fromArray(Array.from(args.defaultProjectionData.mainMatrix as ArrayLike<number>));
    const local = new THREE.Matrix4()
      .makeTranslation(this.origin.x, this.origin.y, this.origin.z ?? 0)
      .scale(new THREE.Vector3(this.unit, -this.unit, this.unit))
      .multiply(new THREE.Matrix4().makeRotationX(Math.PI / 2));
    this.camera.projectionMatrix = projection.multiply(local);
    this.renderer.resetState();
    this.renderer.render(this.scene, this.camera);
    // Keep animating: vehicles glide, ferries bob, the selection ring pulses.
    this.map.triggerRepaint();
  }
}
