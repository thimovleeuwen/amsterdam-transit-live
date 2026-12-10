import { Component, computed, inject, signal, viewChild } from '@angular/core';
import { DecimalPipe } from '@angular/common';
import { toSignal } from '@angular/core/rxjs-interop';
import { interval, map } from 'rxjs';
import { TransitMap } from './components/transit-map';
import { TripPanel } from './components/trip-panel';
import { TripService } from './services/trip.service';
import { Vehicle, VehicleKind } from './models/vehicle';
import { REFRESH_MS, VehicleService } from './services/vehicle.service';

/** Readable names for the operator codes used in the Dutch GTFS feed. */
const OPERATOR_NAMES: Record<string, string> = {
  GVB: 'GVB', CXX: 'Connexxion', EBS: 'EBS', ARR: 'Arriva', QBUZZ: 'Qbuzz', MEERPLUS: 'R-net (Meerplus)',
  ALLGO: 'allGo', TRANSDEV: 'Transdev', UOV: 'U-OV', KEOLIS: 'Keolis', RET: 'RET', HTM: 'HTM',
};

export interface LineGroup {
  key: string;
  kind: VehicleKind;
  line: string;
  operator: string;
  count: number;
  scheduled: boolean;
  destinations: string[];
}

const naturalLine = (a: string, b: string) => a.localeCompare(b, 'nl', { numeric: true });

@Component({
  selector: 'app-root',
  imports: [TransitMap, TripPanel, DecimalPipe],
  templateUrl: './app.html',
  styleUrl: './app.css',
})
export class App {
  private readonly service = inject(VehicleService);
  private readonly tripService = inject(TripService);
  private readonly mapCmp = viewChild.required(TransitMap);

  readonly loading = this.service.loading;
  readonly error = this.service.error;
  readonly response = this.service.response;
  readonly clockOffsetMs = this.service.clockOffsetMs;
  readonly otherWarnings = computed(() => (this.response()?.warnings ?? []).filter((w) => w !== this.error()));

  // ---- filters
  readonly showBuses = signal(true);
  readonly showFerries = signal(true);
  readonly operatorFilter = signal<string | null>(null);
  readonly query = signal('');
  readonly focusLine = signal<string | null>(null);
  readonly selectedId = signal<string | null>(null);
  readonly follow = signal(false);
  readonly orbit = signal(false);
  readonly is3d = signal(true);

  readonly trip = computed(() => {
    const st = this.tripService.state();
    return st.status === 'ok' && st.trip.vehicleId === this.selectedId() ? st.trip : null;
  });
  readonly tripLoading = computed(() => this.tripService.state().status === 'loading');

  /** 1 s clock for "updated x s ago". */
  readonly now = toSignal(interval(1000).pipe(map(() => Date.now())), { initialValue: Date.now() });
  readonly refreshSeconds = REFRESH_MS / 1000;

  readonly all = this.service.vehicles;

  /** Vehicles matching kind / operator / search filters. */
  private readonly filteredIgnoringFocus = computed(() => {
    const q = this.query().trim().toLowerCase();
    const op = this.operatorFilter();
    return this.all().filter((v) =>
      (v.kind === 'bus' ? this.showBuses() : this.showFerries()) &&
      (!op || v.operator === op) &&
      (!q || `${v.line} ${v.headsign ?? ''} ${v.routeName}`.toLowerCase().includes(q)));
  });

  /** What the map shows: the filters above plus the focused line. */
  readonly filtered = computed(() => {
    const focus = this.focusLine();
    const list = this.filteredIgnoringFocus();
    return focus ? list.filter((v) => lineKey(v) === focus) : list;
  });

  readonly stats = computed(() => {
    const all = this.all();
    const buses = all.filter((v) => v.kind === 'bus');
    const ferries = all.filter((v) => v.kind === 'ferry');
    return {
      buses: buses.length,
      ferries: ferries.length,
      ferriesLive: ferries.filter((v) => v.source === 'live').length,
      lines: new Set(all.map(lineKey)).size,
      operators: new Set(all.map((v) => v.operator)).size,
    };
  });

  readonly operators = computed(() => {
    const counts = new Map<string, number>();
    for (const v of this.all()) counts.set(v.operator, (counts.get(v.operator) ?? 0) + 1);
    return [...counts.entries()]
      .map(([code, count]) => ({ code, name: OPERATOR_NAMES[code] ?? code, count }))
      .sort((a, b) => b.count - a.count);
  });

  /** Line list for the sidebar (also the accessible table view of the map). */
  readonly lines = computed<LineGroup[]>(() => {
    const groups = new Map<string, LineGroup>();
    // Ignore the line focus itself so the list keeps showing all lines.
    for (const v of this.filteredIgnoringFocus()) {
      const key = lineKey(v);
      let g = groups.get(key);
      if (!g) {
        g = { key, kind: v.kind, line: v.line, operator: v.operator, count: 0, scheduled: v.source === 'scheduled', destinations: [] };
        groups.set(key, g);
      }
      g.count++;
      if (v.headsign && !g.destinations.includes(v.headsign)) g.destinations.push(v.headsign);
    }
    return [...groups.values()].sort((a, b) =>
      a.kind !== b.kind ? (a.kind === 'ferry' ? -1 : 1) : naturalLine(a.line, b.line) || a.operator.localeCompare(b.operator));
  });

  /** The selected vehicle (kept while it is briefly missing from a refresh). */
  private lastSelected: Vehicle | null = null;
  readonly selected = computed(() => {
    const id = this.selectedId();
    if (!id) return (this.lastSelected = null);
    const v = this.all().find((x) => x.id === id);
    if (v) this.lastSelected = v;
    return this.lastSelected?.id === id ? this.lastSelected : null;
  });

  readonly updatedAgo = computed(() => {
    const r = this.response();
    return r ? Math.max(0, Math.round((this.now() - r.generatedAt) / 1000)) : null;
  });

  readonly feedAge = computed(() => {
    const ts = this.response()?.feedTimestamp;
    return ts ? Math.max(0, Math.round(this.now() / 1000 - ts)) : null;
  });

  operatorName(code: string): string {
    return OPERATOR_NAMES[code] ?? code;
  }



  toggleLine(key: string): void {
    this.select(null);
    this.focusLine.update((cur) => (cur === key ? null : key));
  }

  toggleOperator(code: string): void {
    this.focusLine.set(null);
    this.operatorFilter.update((cur) => (cur === code ? null : code));
  }

  onQuery(value: string): void {
    this.focusLine.set(null);
    this.query.set(value);
  }

  select(id: string | null): void {
    if (id !== this.selectedId()) this.follow.set(false);
    this.selectedId.set(id);
    this.tripService.vehicleId.set(id);
  }

  flyToSelected(): void {
    const id = this.selectedId();
    if (id) this.mapCmp().flyToVehicle(id);
  }

  toggleFollow(): void {
    const on = !this.follow();
    this.follow.set(on);
    if (on) { this.orbit.set(false); this.flyToSelected(); }
  }

  toggleOrbit(): void {
    this.orbit.update((o) => !o);
    if (this.orbit()) this.follow.set(false);
  }

  toggle3d(): void {
    this.is3d.set(this.mapCmp().toggle3d());
  }

  /** Shown as a hint in the map toolbar. */
  readonly isMac = /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);

  onUserMoved(): void {
    this.orbit.set(false);
    this.follow.set(false);
  }

  resetFilters(): void {
    this.showBuses.set(true);
    this.showFerries.set(true);
    this.operatorFilter.set(null);
    this.query.set('');
    this.focusLine.set(null);
    this.select(null);
    this.mapCmp().resetView();
  }
}

export function lineKey(v: Pick<Vehicle, 'kind' | 'operator' | 'line'>): string {
  return `${v.kind}:${v.operator}:${v.line}`;
}
