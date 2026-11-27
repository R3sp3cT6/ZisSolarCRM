import { slotsForDay } from './energy';
import { addDays } from './forecast-model';

// The caller supplies a "runs" CTE scoped to the owner and issue window.
// Select a single snapshot before filtering hours, model version or trial availability.
export const DAY_AHEAD_SNAPSHOTS_SQL = `day_snapshots AS (
    SELECT DISTINCT ON (d.value->>'date')
      d.value AS day, r.issued_at, r.model_version, r.id
    FROM runs r
    CROSS JOIN LATERAL jsonb_array_elements(r.payload->'days') d(value)
    WHERE (r.issued_at AT TIME ZONE 'Europe/Skopje')::date =
          (d.value->>'date')::date - 1
      AND r.issued_at <= (((d.value->>'date')::date - 1 + interval '18 hours') AT TIME ZONE 'UTC')
    ORDER BY d.value->>'date', r.issued_at DESC, r.id ASC
  )`;

export const BOUNDED_DAY_AHEAD_SNAPSHOTS = `WITH runs AS (
  SELECT id, issued_at, model_version, payload FROM forecast_runs
  WHERE owner=? AND issued_at>=?::timestamptz AND issued_at<?::timestamptz
), ${DAY_AHEAD_SNAPSHOTS_SQL}`;

// The delivery date range is [firstDay, endDay), using the plant's local calendar.
export function dayAheadIssueBounds(firstDay: string, endDay: string) {
  return [firstDay, endDay].map(
    (day) => slotsForDay(addDays(day, -1))[0].start,
  );
}
