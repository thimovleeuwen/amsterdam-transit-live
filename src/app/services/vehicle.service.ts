import { Injectable, computed, signal } from '@angular/core';
import { VehiclesResponse } from '../models/vehicle';
import { type MotionMode, TransitEngine } from '../engine/engine';

/**
 * How often the dashboard pulls fresh feed data. Vehicles send a GPS position about once a
 * minute; polling more often than that makes new ones show up sooner.
 */
export const REFRESH_MS = 10_000;

/**
 * Where the realtime feeds are fetched from. Locally the dev server proxies /feed to OVapi;
 * on GitHub Pages, config.json (written by the deploy workflow) points at the Cloudflare Worker.
 */
async function feedBase(): Promise<string> {
  try {
    const res = await fetch('config.json', { cache: 'no-store' });
    if (res.ok) {
      const cfg = (await res.json()) as { feedRelay?: string };
      if (cfg.feedRelay) return cfg.feedRelay.replace(/\/+$/, '');
    }
  } catch { /* fall through */ }
  return 'feed';
}

const MOTION_KEY = 'motion';

/** The visitor's last choice; GPS only unless they picked smooth. */
function savedMotion(): MotionMode {
  try {
    return localStorage.getItem(MOTION_KEY) === 'smooth' ? 'smooth' : 'gps';
  } catch {
    return 'gps'; // storage blocked
  }
}

type State =
  | { status: 'loading' }
  | { status: 'ok'; data: VehiclesResponse };

@Injectable({ providedIn: 'root' })
export class VehicleService {
  private readonly enginePromise = feedBase().then((base) => new TransitEngine(base));
  private readonly state = signal<State>({ status: 'loading' });
  private readonly refreshTick = signal(0);
  /** Data clock minus browser clock (ms); 0 now that the engine runs in the browser. */
  readonly clockOffsetMs = signal(0);

  /** How buses and trams move between GPS positions. */
  readonly motion = signal<MotionMode>(savedMotion());

  constructor() {
    void this.enginePromise.then((engine) => engine.setMotion(this.motion()));
    const tick = async () => {
      const engine = await this.enginePromise;
      try {
        const data = await engine.refresh();
        this.state.set({ status: 'ok', data });
        this.refreshTick.update((n) => n + 1);
      } finally {
        // Wait a little longer while the tab is hidden.
        setTimeout(tick, document.hidden ? REFRESH_MS * 3 : REFRESH_MS);
      }
    };
    void tick();
  }

  async setMotion(mode: MotionMode): Promise<void> {
    this.motion.set(mode);
    try { localStorage.setItem(MOTION_KEY, mode); } catch { /* storage blocked: lasts this visit */ }
    const data = await (await this.enginePromise).setMotion(mode);
    if (this.state().status === 'ok') this.state.set({ status: 'ok', data });
  }

  /** Trip details for the trip panel. */
  async tripDetails(id: string) {
    return (await this.enginePromise).tripDetails(id);
  }

  readonly loading = computed(() => this.state().status === 'loading');
  readonly error = computed(() => {
    const s = this.state();
    return s.status === 'ok' ? (s.data.warnings.find((w) => w.startsWith('Realtime feed')) ?? null) : null;
  });
  readonly response = computed(() => {
    const s = this.state();
    return s.status === 'ok' ? s.data : null;
  });
  readonly vehicles = computed(() => this.response()?.vehicles ?? []);
  /** Increments on each successful refresh. */
  readonly refreshCount = this.refreshTick.asReadonly();
}
