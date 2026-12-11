import {
  Component, ElementRef, NgZone, OnDestroy, afterNextRender, effect, inject, input, output, untracked, viewChild,
} from '@angular/core';
import * as maplibregl from 'maplibre-gl';
import { type GeoJSONSource, type Map as MlMap } from 'maplibre-gl';
import type * as GeoJSON from 'geojson';
import { TripDetails, Vehicle, VehicleKind } from '../models/vehicle';
import { VehicleLayer } from '../map/vehicle-layer';

// MapLibre v6 runs its tile parsing in a web worker shipped as a separate file (copied to /maplibre by angular.json).
maplibregl.setWorkerUrl(new URL('maplibre/maplibre-gl-worker.mjs', document.baseURI).href);

const STYLE_URL = 'https://tiles.openfreemap.org/styles/liberty';
const CENTER: [number, number] = [4.9003, 52.3779];
const HOME = { center: CENTER, zoom: 14.1, pitch: 60, bearing: -28 };

const KIND_NAME: Record<VehicleKind, string> = { bus: 'Bus', tram: 'Tram', ferry: 'Ferry' };
const EMPTY: GeoJSON.FeatureCollection = { type: 'FeatureCollection', features: [] };

@Component({
  selector: 'app-transit-map',
  template: `<div #map class="map" role="application" aria-label="3D map of buses, trams and ferries in Amsterdam"></div>`,
  styles: `
    :host { display: block; position: relative; }
    .map { position: absolute; inset: 0; }
  `,
})
export class TransitMap implements OnDestroy {
  readonly vehicles = input.required<Vehicle[]>();
  readonly selectedId = input<string | null>(null);
  readonly focusLine = input<string | null>(null);
  readonly trip = input<TripDetails | null>(null);
  readonly follow = input(false);
  readonly orbit = input(false);
  /** Server clock minus browser clock (ms); vehicle paths are timed in server time. */
  readonly clockOffsetMs = input(0);
  /** Screen space covered by panels (px); the camera centres within the rest. */
  readonly insets = input<{ bottom: number; right: number }>({ bottom: 0, right: 0 });
  readonly vehicleSelected = output<string | null>();
  /** Emitted when the user grabs the map, which stops orbit / follow. */
  readonly userMoved = output<void>();
  /** Emitted when the user changes the camera angle with ⌘/Ctrl + drag (stops orbit, keeps follow). */
  readonly angleChanged = output<void>();

  private readonly zone = inject(NgZone);
  private readonly mapEl = viewChild.required<ElementRef<HTMLDivElement>>('map');
  private map: MlMap | null = null;
  private readonly layer = new VehicleLayer();
  private ready = false;
  private readonly labels = new Map<string, { marker: maplibregl.Marker; el: HTMLElement; key: string; kind: VehicleKind }>();
  private raf = 0;
  private lastRouteDraw = 0;
  private readonly cleanup: (() => void)[] = [];

  constructor() {
    afterNextRender(() => this.zone.runOutsideAngular(() => this.init()));
    effect(() => {
      const vehicles = this.vehicles();
      const selected = this.selectedId();
      untracked(() => this.sync(vehicles, selected));
    });
    effect(() => {
      const line = this.focusLine();
      untracked(() => this.fitToLine(line));
    });
    effect(() => this.layer.setClockOffset(this.clockOffsetMs()));
    effect(() => {
      const { bottom, right } = this.insets();
      if (this.map) this.map.easeTo({ padding: { top: 0, left: 0, bottom, right }, duration: 400 });
    });
    effect(() => {
      const trip = this.trip();
      untracked(() => this.drawRoute(trip));
    });
  }

  private init(): void {
    const map = new maplibregl.Map({
      container: this.mapEl().nativeElement,
      style: STYLE_URL,
      center: CENTER,
      zoom: 11.2,
      pitch: 0,
      bearing: 0,
      maxPitch: 75,
      canvasContextAttributes: { antialias: true },
      attributionControl: { compact: true, customAttribution: 'Transit data: <a href="https://ovapi.nl" target="_blank">OVapi</a>' },
    });
    this.map = map;
    map.setPadding({ top: 0, left: 0, ...this.insets() });
    map.addControl(new maplibregl.NavigationControl({ visualizePitch: true }), 'bottom-right');
    map.addControl(new maplibregl.ScaleControl({ unit: 'metric' }), 'bottom-left');

    map.on('style.load', () => {
      // On phones keep the attribution folded into its (i) button.
      if (matchMedia('(max-width: 900px)').matches) {
        map.getContainer().querySelector('.maplibregl-ctrl-attrib')?.classList.remove('maplibregl-compact-show');
      }
      this.styleBasemap(map);
      this.addRouteLayers(map);
      map.addLayer(this.layer);
      this.ready = true;
      this.sync(this.vehicles(), this.selectedId());
      this.drawRoute(this.trip());
      // Intro: swoop from a flat city overview into a tilted 3D view.
      map.flyTo({ ...HOME, ...this.homeZoom(), duration: 4500, curve: 1.2, essential: true });
    });

    map.on('click', (e) => {
      const id = this.layer.pick(e.point);
      this.zone.run(() => this.vehicleSelected.emit(id));
    });
    map.on('mousemove', (e) => {
      map.getCanvas().style.cursor = this.layer.pick(e.point) ? 'pointer' : '';
    });
    const grabbed = (e: { originalEvent?: unknown }) => {
      if (e.originalEvent) this.zone.run(() => this.userMoved.emit());
    };
    map.on('dragstart', grabbed);
    map.on('rotatestart', grabbed);
    map.on('pitchstart', grabbed);
    map.on('wheel', () => this.zone.run(() => this.userMoved.emit()));
    this.installAngleDrag(map);

    const loop = () => {
      this.tick();
      this.raf = requestAnimationFrame(loop);
    };
    this.raf = requestAnimationFrame(loop);
  }

  /**
   * ⌘ + drag (Ctrl + drag on Windows/Linux): left/right rotates the view, up/down tilts it.
   * Runs in the capture phase so MapLibre doesn't start panning at the same time.
   */
  private installAngleDrag(map: MlMap): void {
    const container = map.getContainer();
    let drag: { x: number; y: number; bearing: number; pitch: number; moved: boolean } | null = null;
    const modifier = (e: MouseEvent | KeyboardEvent) => e.metaKey || e.ctrlKey;

    const onDown = (e: MouseEvent) => {
      if (e.button !== 0 || !modifier(e)) return;
      if ((e.target as HTMLElement).closest('.maplibregl-ctrl')) return; // leave the zoom/compass buttons alone
      e.preventDefault();
      e.stopImmediatePropagation();
      drag = { x: e.clientX, y: e.clientY, bearing: map.getBearing(), pitch: map.getPitch(), moved: false };
      container.classList.add('angle-dragging');
      window.addEventListener('mousemove', onMove, true);
      window.addEventListener('mouseup', onUp, true);
    };
    const onMove = (e: MouseEvent) => {
      if (!drag) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      const dx = e.clientX - drag.x;
      const dy = e.clientY - drag.y;
      if (!drag.moved && Math.hypot(dx, dy) > 3) {
        drag.moved = true;
        this.zone.run(() => this.angleChanged.emit());
      }
      map.jumpTo({
        bearing: drag.bearing + dx * 0.4,
        pitch: Math.min(map.getMaxPitch(), Math.max(0, drag.pitch - dy * 0.35)),
      });
    };
    const onUp = (e: MouseEvent) => {
      if (!drag) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      const moved = drag.moved;
      drag = null;
      container.classList.remove('angle-dragging');
      window.removeEventListener('mousemove', onMove, true);
      window.removeEventListener('mouseup', onUp, true);
      // Swallow the click that follows a drag so it doesn't deselect the vehicle.
      if (moved) container.addEventListener('click', (c) => { c.stopImmediatePropagation(); c.preventDefault(); }, { capture: true, once: true });
    };
    container.addEventListener('mousedown', onDown, true);
    // Ctrl+click on a Mac opens a context menu; suppress it on the map so Ctrl+drag works too.
    container.addEventListener('contextmenu', (e) => { if ((e as MouseEvent).ctrlKey) e.preventDefault(); }, true);

    // Show a "rotate" cursor while the modifier is held over the map.
    const onKey = (e: KeyboardEvent) => container.classList.toggle('angle-ready', modifier(e));
    window.addEventListener('keydown', onKey);
    window.addEventListener('keyup', onKey);
    window.addEventListener('blur', () => container.classList.remove('angle-ready'));
    this.cleanup.push(() => {
      window.removeEventListener('keydown', onKey);
      window.removeEventListener('keyup', onKey);
    });
  }

  /** Adjust the OpenFreeMap "liberty" style towards the dashboard palette and add sky/haze. */
  private styleBasemap(map: MlMap): void {
    const setPaint = (layer: string, prop: Parameters<MlMap['setPaintProperty']>[1], value: Parameters<MlMap['setPaintProperty']>[2]) => {
      if (map.getLayer(layer)) map.setPaintProperty(layer, prop, value);
    };
    setPaint('water', 'fill-color', '#9ec5e8');
    setPaint('building', 'fill-color', '#e4e1dc');
    if (map.getLayer('building-3d')) {
      map.setLayerZoomRange('building-3d', 14, 24);
      setPaint('building-3d', 'fill-extrusion-color', [
        'interpolate', ['linear'], ['coalesce', ['get', 'render_height'], 0],
        0, '#efe9e1', 15, '#e3ddd4', 40, '#d6dbe4', 120, '#c3cddc',
      ]);
      setPaint('building-3d', 'fill-extrusion-opacity', 0.92);
    }
    map.setSky({
      'sky-color': '#7fb2e6',
      'horizon-color': '#dbe9f7',
      'fog-color': '#eef3f9',
      'sky-horizon-blend': 0.6,
      'horizon-fog-blend': 0.6,
      'fog-ground-blend': 0.85,
    });
    map.setLight({ anchor: 'map', position: [1.4, 210, 40], intensity: 0.35, color: '#ffffff' });
  }

  private addRouteLayers(map: MlMap): void {
    for (const id of ['route-done', 'route-todo', 'route-stops']) map.addSource(id, { type: 'geojson', data: EMPTY });
    map.addLayer({
      id: 'route-todo', type: 'line', source: 'route-todo',
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: { 'line-color': '#0a4aa6', 'line-width': ['interpolate', ['linear'], ['zoom'], 11, 3, 16, 8], 'line-opacity': 0.9 },
    });
    map.addLayer({
      id: 'route-done', type: 'line', source: 'route-done',
      layout: { 'line-cap': 'round', 'line-join': 'round' },
      paint: { 'line-color': '#8a94a3', 'line-width': ['interpolate', ['linear'], ['zoom'], 11, 2, 16, 6], 'line-dasharray': [1, 1.5], 'line-opacity': 0.9 },
    });
    map.addLayer({
      id: 'route-stops', type: 'circle', source: 'route-stops',
      paint: {
        'circle-radius': ['case', ['get', 'next'], 8, 5],
        'circle-color': ['case', ['get', 'passed'], '#8a94a3', ['get', 'next'], '#ffb000', '#ffffff'],
        'circle-stroke-color': ['case', ['get', 'passed'], '#ffffff', '#0a4aa6'],
        'circle-stroke-width': 2.5,
        'circle-pitch-alignment': 'map',
      },
    });
    map.addLayer({
      id: 'route-stop-labels', type: 'symbol', source: 'route-stops',
      minzoom: 13,
      layout: {
        'text-field': ['get', 'name'],
        'text-font': ['Noto Sans Regular'],
        'text-size': ['case', ['get', 'next'], 13, 11],
        'text-offset': [0, 1.2],
        'text-anchor': 'top',
        'text-optional': true,
      },
      paint: { 'text-color': '#06214f', 'text-halo-color': '#ffffff', 'text-halo-width': 1.6 },
    });
  }

  private drawRoute(trip: TripDetails | null): void {
    const map = this.map;
    if (!map || !this.ready) return;
    const pos = trip ? this.layer.positionOf(trip.vehicleId) : null;
    let done: number[][] = [];
    let todo: number[][] = [];
    if (trip) {
      // Follow the street shape when we have one; otherwise connect the stops.
      const coords: number[][] = trip.shape ?? trip.stops.map((s) => [s.lon, s.lat]);
      const stopIdx = trip.shape && trip.stopShapeIndex ? trip.stopShapeIndex : trip.stops.map((_, i) => i);
      const cur = trip.currentIndex;
      if (cur < 0) todo = coords;
      else if (!pos) {
        done = coords.slice(0, stopIdx[cur] + 1);
        todo = coords.slice(stopIdx[cur]);
      } else {
        // Split the line at the vertex nearest the (animated) vehicle, searching around its current stop.
        const lo = stopIdx[cur] ?? 0;
        const hi = trip.nextIndex != null ? stopIdx[trip.nextIndex] ?? coords.length - 1 : coords.length - 1;
        let k = lo, best = Infinity;
        for (let i = Math.max(0, lo - 2); i <= Math.min(coords.length - 1, hi + 2); i++) {
          const d = (coords[i][0] - pos[0]) ** 2 + ((coords[i][1] - pos[1]) * 1.6) ** 2;
          if (d < best) { best = d; k = i; }
        }
        // Use the vertex behind the vehicle so the split doesn't jump ahead of it.
        const next = coords[k + 1];
        const prev = coords[k - 1];
        const ahead = next && prev
          ? ((next[0] - prev[0]) * (pos[0] - coords[k][0]) + (next[1] - prev[1]) * (pos[1] - coords[k][1])) > 0
          : true;
        const cut = ahead ? k : Math.max(0, k - 1);
        done = [...coords.slice(0, cut + 1), pos];
        todo = [pos, ...coords.slice(cut + 1)];
      }
    }
    const line = (c: number[][]): GeoJSON.FeatureCollection => ({
      type: 'FeatureCollection',
      features: c.length >= 2 ? [{ type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: c } }] : [],
    });
    (map.getSource('route-done') as GeoJSONSource).setData(line(done));
    (map.getSource('route-todo') as GeoJSONSource).setData(line(todo));
    (map.getSource('route-stops') as GeoJSONSource).setData({
      type: 'FeatureCollection',
      features: (trip?.stops ?? []).map((s, i) => ({
        type: 'Feature' as const,
        properties: {
          name: s.name.replace(/^[^,]+,\s*/, ''),
          passed: i < trip!.currentIndex || (i === trip!.currentIndex && !trip!.atStop),
          next: i === trip!.nextIndex,
        },
        geometry: { type: 'Point' as const, coordinates: [s.lon, s.lat] },
      })),
    });
  }

  private sync(vehicles: Vehicle[], selectedId: string | null): void {
    if (!this.map || !this.ready) return;
    this.layer.setVehicles(vehicles);
    this.layer.setSelected(selectedId);

    // Floating line-number badges above each vehicle.
    const seen = new Set<string>();
    for (const v of vehicles) {
      seen.add(v.id);
      const key = `${v.kind}|${v.source}|${v.line}|${v.id === selectedId}`;
      let label = this.labels.get(v.id);
      if (!label) {
        // MapLibre owns the wrapper's transform (positioning); the badge inside can be styled freely.
        const wrap = document.createElement('div');
        wrap.className = 'vmarker';
        const el = document.createElement('button');
        el.type = 'button';
        wrap.appendChild(el);
        el.addEventListener('click', (e) => { e.stopPropagation(); this.zone.run(() => this.vehicleSelected.emit(v.id)); });
        const marker = new maplibregl.Marker({ element: wrap, anchor: 'bottom', offset: [0, -18] })
          .setLngLat([v.lon, v.lat]).addTo(this.map);
        label = { marker, el, key: '', kind: v.kind };
        this.labels.set(v.id, label);
      }
      if (label.key !== key) {
        label.el.className = `vlabel vlabel-${v.kind} vlabel-${v.source}${v.id === selectedId ? ' vlabel-selected' : ''}`;
        label.el.textContent = v.line;
        label.el.setAttribute('aria-label', `${KIND_NAME[v.kind]} ${v.line}${v.headsign ? ' to ' + v.headsign : ''}`);
        label.marker.getElement().style.zIndex = v.id === selectedId ? '2' : '';
        label.key = key;
      }
    }
    for (const [id, l] of this.labels) {
      if (!seen.has(id)) { l.marker.remove(); this.labels.delete(id); }
    }
  }

  /** Per-frame: keep labels on the animated models, follow / orbit the camera. */
  private tick(): void {
    const map = this.map;
    if (!map || !this.ready) return;
    const zoom = map.getZoom();
    const showLabels = zoom >= 12.6;
    const selected = this.selectedId();
    // Float each badge just above its model's roof.
    const lift = {
      bus: Math.round(8 + this.layer.roofHeightPx('bus', CENTER[1])),
      tram: Math.round(8 + this.layer.roofHeightPx('tram', CENTER[1])),
      ferry: Math.round(8 + this.layer.roofHeightPx('ferry', CENTER[1])),
    };
    for (const [id, l] of this.labels) {
      const pos = this.layer.positionOf(id);
      if (pos) l.marker.setLngLat(pos);
      l.marker.setOffset([0, -lift[l.kind]]);
      l.marker.getElement().style.display = showLabels || id === selected ? '' : 'none';
    }
    if (this.follow() && selected && !map.isMoving()) {
      const pos = this.layer.positionOf(selected);
      if (pos) map.jumpTo({ center: pos });
    }
    if (this.orbit() && !map.isMoving()) map.setBearing(map.getBearing() + 0.06);
    // Keep the travelled / remaining split of the route attached to the moving vehicle.
    const trip = this.trip();
    const now = performance.now();
    if (trip && now - this.lastRouteDraw > 500) {
      this.lastRouteDraw = now;
      this.drawRoute(trip);
    }
  }

  private fitToLine(line: string | null): void {
    if (!this.map || !line) return;
    const pts = this.vehicles().map((v) => [v.lon, v.lat] as [number, number]);
    if (!pts.length) return;
    if (pts.length === 1) {
      this.map.flyTo({ center: pts[0], zoom: 16, pitch: 60, duration: 1500 });
      return;
    }
    const bounds = pts.reduce((b, p) => b.extend(p), new maplibregl.LngLatBounds(pts[0], pts[0]));
    this.map.fitBounds(bounds, { padding: 90, maxZoom: 15.5, pitch: 55, bearing: this.map.getBearing(), duration: 1500 });
  }

  /** Fly to a vehicle in close-up. */
  /** Narrow screens see less of the city at the same zoom: start slightly further out. */
  private homeZoom(): { zoom: number } {
    const w = this.mapEl().nativeElement.clientWidth;
    return { zoom: w < 600 ? 14 : HOME.zoom };
  }

  flyToVehicle(id: string): void {
    const pos = this.layer.positionOf(id);
    if (pos && this.map) this.map.flyTo({ center: pos, zoom: 17, pitch: 65, duration: 1800, essential: true });
  }

  resetView(): void {
    this.map?.flyTo({ ...HOME, ...this.homeZoom(), duration: 2000 });
  }

  /** Toggle between a tilted 3D view and a flat top-down view; returns true if now 3D. */
  toggle3d(): boolean {
    if (!this.map) return true;
    const to3d = this.map.getPitch() < 20;
    this.map.easeTo({ pitch: to3d ? 62 : 0, bearing: to3d ? -28 : 0, duration: 1200 });
    return to3d;
  }

  ngOnDestroy(): void {
    cancelAnimationFrame(this.raf);
    this.cleanup.forEach((fn) => fn());
    this.map?.remove();
  }
}
