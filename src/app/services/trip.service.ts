import { Injectable, inject, signal } from '@angular/core';
import { toObservable, toSignal } from '@angular/core/rxjs-interop';
import { catchError, from, map, of, startWith, switchMap, timer } from 'rxjs';
import { TripDetails } from '../models/vehicle';
import { VehicleService } from './vehicle.service';

type TripState = { status: 'idle' } | { status: 'loading' } | { status: 'ok'; trip: TripDetails } | { status: 'error' };

/** Local work only (feeds are cached by the engine), so keep the next stop in step with the moving model. */
const TRIP_REFRESH_MS = 2_000;

/** Computes (and keeps refreshing) the stop times of the selected vehicle's trip. */
@Injectable({ providedIn: 'root' })
export class TripService {
  private readonly vehicles = inject(VehicleService);
  readonly vehicleId = signal<string | null>(null);

  readonly state = toSignal(
    toObservable(this.vehicleId).pipe(
      switchMap((id) => {
        if (!id) return of<TripState>({ status: 'idle' });
        let last: TripDetails | null = null;
        return timer(0, TRIP_REFRESH_MS).pipe(
          switchMap(() =>
            from(this.vehicles.tripDetails(id)).pipe(
              map((trip): TripState => {
                if (!trip) return last ? { status: 'ok', trip: last } : { status: 'error' };
                last = trip;
                return { status: 'ok', trip };
              }),
              // Keep showing the last good data if a refresh fails.
              catchError(() => of<TripState>(last ? { status: 'ok', trip: last } : { status: 'error' })),
            ),
          ),
          startWith<TripState>({ status: 'loading' }),
        );
      }),
    ),
    { initialValue: { status: 'idle' } as TripState },
  );
}
