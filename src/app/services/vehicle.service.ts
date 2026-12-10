import { Injectable, computed, signal } from '@angular/core';
import { VehiclesResponse } from '../models/vehicle';
import { TransitEngine } from '../engine/engine';

/**
 * How often the dashboard pulls fresh feed data. Vehicles move continuously in between
 * along their predicted paths, so this only affects how fast corrections arrive.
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

  constructor() {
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
