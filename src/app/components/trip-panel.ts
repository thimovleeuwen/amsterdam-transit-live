import { Component, ElementRef, computed, effect, input, output, viewChild } from '@angular/core';
import { TripDetails, TripStop, Vehicle } from '../models/vehicle';

const OPERATOR_NAMES: Record<string, string> = {
  GVB: 'GVB', CXX: 'Connexxion', EBS: 'EBS', ARR: 'Arriva', QBUZZ: 'Qbuzz', MEERPLUS: 'R-net',
  ALLGO: 'allGo', TRANSDEV: 'Transdev', UOV: 'U-OV',
};

const hhmm = (epoch: number | null) =>
  epoch == null ? '' : new Date(epoch * 1000).toLocaleTimeString('nl-NL', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Amsterdam' });

/** Stop names in the feed are "Town, Stop"; show the stop part, keep the town for other towns. */
const stopName = (name: string) => name.replace(/^Amsterdam,\s*/, '');

@Component({
  selector: 'app-trip-panel',
  templateUrl: './trip-panel.html',
  styleUrl: './trip-panel.css',
})
export class TripPanel {
  readonly vehicle = input.required<Vehicle>();
  readonly trip = input<TripDetails | null>(null);
  readonly loading = input(false);
  /** Current time, epoch ms (ticks every second in the parent). */
  readonly now = input.required<number>();
  readonly following = input(false);

  readonly close = output<void>();
  readonly flyTo = output<void>();
  readonly toggleFollow = output<void>();
  /** Header tapped (phones: expand / shrink the sheet). */
  readonly toggleSize = output<void>();
  readonly expanded = input(false);
  /** Position is predicted between GPS fixes. */
  readonly smooth = input(false);

  private readonly timeline = viewChild<ElementRef<HTMLElement>>('timeline');
  private readonly body = viewChild<ElementRef<HTMLElement>>('body');
  private readonly here = viewChild<ElementRef<HTMLElement>>('here');
  private scrolledFor: string | null = null;

  readonly icon = computed(() => ({ bus: '🚌', tram: '🚋', ferry: '⛴' })[this.vehicle().kind]);
  readonly kindName = computed(() => ({ bus: 'Bus', tram: 'Tram', ferry: 'Ferry' })[this.vehicle().kind]);
  readonly hhmm = hhmm;
  readonly stopName = stopName;
  readonly Math = Math;

  constructor() {
    // Scroll the route timeline to the vehicle's position when a trip is first shown.
    effect(() => {
      const trip = this.trip();
      const here = this.here()?.nativeElement;
      const list = this.timeline()?.nativeElement;
      const body = this.body()?.nativeElement;
      if (!trip || !here || !list || !body || this.scrolledFor === trip.vehicleId) return;
      this.scrolledFor = trip.vehicleId;
      // Desktop: centre the stop list on the vehicle. Phones scroll the whole card body and
      // keep the countdown in view first.
      if (list.scrollHeight <= list.clientHeight + 1) return;
      const box = list;
      box.scrollTop += here.getBoundingClientRect().top - box.getBoundingClientRect().top - box.clientHeight / 2;
    });
  }

  readonly operatorName = computed(() => OPERATOR_NAMES[this.vehicle().operator] ?? this.vehicle().operator);
  readonly nowSec = computed(() => this.now() / 1000);

  readonly nextStop = computed<TripStop | null>(() => {
    const t = this.trip();
    return t && t.nextIndex != null ? t.stops[t.nextIndex] ?? null : null;
  });

  readonly currentStop = computed<TripStop | null>(() => {
    const t = this.trip();
    return t && t.atStop && t.currentIndex >= 0 ? t.stops[t.currentIndex] ?? null : null;
  });

  /** Seconds until arrival at the next stop. */
  readonly countdown = computed(() => {
    const s = this.nextStop();
    const at = s?.arrival ?? s?.departure;
    return at == null ? null : Math.round(at - this.nowSec());
  });

  /** Seconds until departure from the stop the vehicle is standing at. */
  readonly departsIn = computed(() => {
    const s = this.currentStop();
    const at = s?.departure ?? s?.arrival;
    return at == null ? null : Math.round(at - this.nowSec());
  });

  /** Age of the GPS position of a live vehicle. */
  readonly gpsAge = computed(() => {
    const v = this.vehicle();
    if (v.source !== 'live' || !v.timestamp) return null;
    const sec = Math.max(0, Math.round(this.nowSec() - v.timestamp));
    return sec < 90 ? `${sec} s ago` : `${Math.round(sec / 60)} min ago`;
  });

  readonly tripProgress = computed(() => {
    const t = this.trip();
    if (!t || t.stops.length < 2) return 0;
    const pos = Math.max(0, t.currentIndex) + (t.atStop ? 0 : t.progress);
    return Math.min(1, pos / (t.stops.length - 1));
  });

  readonly delayText = computed(() => {
    const t = this.trip();
    if (!t?.realtime || t.delaySec == null) return null;
    const min = Math.round(t.delaySec / 60);
    if (min >= 1) return { text: `+${min} min late`, cls: 'late' };
    if (min <= -1) return { text: `${-min} min early`, cls: 'early' };
    return { text: 'On time', cls: 'ontime' };
  });

  formatCountdown(sec: number | null): string {
    if (sec == null) return '–';
    if (sec <= 0) return 'Now';
    const m = Math.floor(sec / 60);
    const s = sec % 60;
    return m >= 60 ? `${Math.floor(m / 60)} h ${m % 60} min` : `${m}:${String(s).padStart(2, '0')}`;
  }

  minutesUntil(epoch: number | null): string {
    if (epoch == null) return '';
    const min = Math.round((epoch - this.nowSec()) / 60);
    return min <= 0 ? 'now' : `${min} min`;
  }

  isDelayed(s: TripStop): boolean {
    return s.departure != null && s.scheduledDeparture != null && Math.abs(s.departure - s.scheduledDeparture) >= 60;
  }

  stopState(i: number): 'passed' | 'current' | 'next' | 'upcoming' {
    const t = this.trip()!;
    if (i === t.currentIndex && t.atStop) return 'current';
    if (i <= t.currentIndex) return 'passed';
    if (i === t.nextIndex) return 'next';
    return 'upcoming';
  }
}
