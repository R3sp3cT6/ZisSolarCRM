import 'server-only';
import { db } from '../db/index';
import { localDate, localHour } from './energy';
import { backtestOrigin } from './forecast-backtest';
import {
  BOUNDED_DAY_AHEAD_SNAPSHOTS,
  dayAheadIssueBounds,
} from './forecast-day-ahead-sql';
import {
  fitHourlyFactor,
  type CalibrationRevision,
} from './forecast-hourly-calibration';
import {
  addDays,
  type ForecastConfig,
  type ForecastPayload,
} from './forecast-model';

export const PARALLEL_CALIBRATION_VERSION = 'day-ahead-hour-cloud-v1';
const CONTROL_VERSION = 'weather-solar-v3.2';
const LOOKBACK_DAYS = 14;
const MIN_DAYS = 5;

export type ParallelBaseline = {
  start: string;
  runId: string;
  controlKwh: number;
  cloudLow: number | null;
};

export async function readParallelBaselines(
  owner: string,
  config: ForecastConfig,
  now: Date,
) {
  const today = localDate(now);
  if (
    config.acKw === null ||
    now.toISOString() > backtestOrigin(addDays(today, 1)).originAt
  )
    return null;
  try {
    const rows = await db()
      .prepare(`${BOUNDED_DAY_AHEAD_SNAPSHOTS}
      SELECT s.id AS "runId", h->>'start' AS start,
        (h->>'productionKwh')::double precision AS "controlKwh",
        (h->'weather'->>'cloudLow')::double precision AS "cloudLow"
      FROM day_snapshots s JOIN forecast_runs r ON r.id=s.id
      CROSS JOIN LATERAL jsonb_array_elements(s.day->'hours') h
      WHERE s.model_version=? AND r.payload->'config'->>'version'=?
        AND COALESCE(r.inputs->>'recordedAt',r.inputs->>'retrievedAt')::timestamptz
          BETWEEN s.issued_at AND (((s.day->>'date')::date-1+interval '18 hours') AT TIME ZONE 'UTC')
        AND h->>'productionSource' IN ('weather','weather-history')
        AND h->>'productionKwh' IS NOT NULL
        AND ((h->>'start')::timestamptz AT TIME ZONE 'Europe/Skopje')::date=(s.day->>'date')::date
      ORDER BY h->>'start'`)
      .bind(
        owner,
        ...dayAheadIssueBounds(addDays(today, -LOOKBACK_DAYS), today),
        CONTROL_VERSION,
        config.version,
      )
      .all<ParallelBaseline>();
    return rows.results;
  } catch {
    return null;
  }
}

type TrainingHour = {
  day: string;
  baseKwh: number;
  actual: number;
  cloudLow: number | null;
};
function groupTraining(
  baselines: ParallelBaseline[],
  revisions: CalibrationRevision[],
  origin: Date,
  firstDay: string,
  endDay: string,
) {
  const measurements = new Map<
    number,
    { received: number; actual: number | null }
  >();
  for (const revision of revisions) {
    const start = Date.parse(revision.start),
      received = Date.parse(revision.observedAt);
    // For ties use the last record in the original revision order (created_at, id).
    if (
      start + 3600000 <= received &&
      received < origin.getTime() &&
      received >= (measurements.get(start)?.received ?? -Infinity)
    )
      measurements.set(start, { received, actual: revision.productionKwh });
  }
  const byHour = new Map<number, TrainingHour[]>();
  for (const { start, controlKwh, cloudLow } of baselines) {
    const stamp = Date.parse(start);
    const actual = measurements.get(stamp)?.actual;
    if (
      actual == null ||
      !Number.isFinite(actual) ||
      actual < 0 ||
      !Number.isFinite(controlKwh) ||
      controlKwh <= 0
    )
      continue;
    const day = localDate(start);
    if (day < firstDay || day >= endDay) continue;
    const hour = localHour(start);
    const samples = byHour.get(hour) ?? [];
    samples.push({ day, actual, baseKwh: controlKwh, cloudLow });
    byHour.set(hour, samples);
  }
  return byHour;
}

const distinctDays = (samples: TrainingHour[]) =>
  new Set(samples.map((s) => s.day)).size;
const lowCloudBand = (cloud: number | null | undefined) =>
  cloud != null && Number.isFinite(cloud) && cloud >= 0 && cloud <= 100
    ? cloud >= 50
    : null;

export function makeParallelCalibration(
  forecast: ForecastPayload,
  baselines: ParallelBaseline[] | null,
  revisions: CalibrationRevision[] | null,
) {
  const day = forecast.days[0],
    origin = new Date(forecast.issuedAt),
    capacity = forecast.config.acKw;
  if (
    !day ||
    forecast.version !== CONTROL_VERSION ||
    capacity === null ||
    !Number.isFinite(capacity) ||
    capacity <= 0 ||
    !Number.isFinite(origin.getTime())
  )
    return null;
  const today = localDate(origin);
  if (
    day.date !== addDays(today, 1) ||
    origin.toISOString() > backtestOrigin(day.date).originAt
  )
    return null;
  const firstDay = addDays(today, -LOOKBACK_DAYS);
  const byHour = groupTraining(
    baselines ?? [],
    revisions ?? [],
    origin,
    firstDay,
    today,
  );
  return {
    version: PARALLEL_CALIBRATION_VERSION,
    controlId: forecast.id,
    date: day.date,
    status:
      baselines && revisions ? ('ready' as const) : ('unavailable' as const),
    firstTrainingDay: firstDay,
    lastTrainingDay: addDays(today, -1),
    baselineRunIds: [...new Set((baselines ?? []).map((b) => b.runId))],
    hours: day.hours.map((hour) => {
      const controlKwh = hour.productionKwh;
      const eligible =
        controlKwh !== null &&
        Number.isFinite(controlKwh) &&
        controlKwh >= 0 &&
        (hour.productionSource === 'weather' ||
          hour.productionSource === 'weather-history');
      const samples = eligible ? (byHour.get(localHour(hour.start)) ?? []) : [];
      const band = lowCloudBand(hour.weather?.cloudLow);
      const cloudSamples = band === null
        ? []
        : samples.filter(s => lowCloudBand(s.cloudLow) === band);
      const hourDays = distinctDays(samples),
        cloudDays = distinctDays(cloudSamples);
      const hourFactor =
        hourDays >= MIN_DAYS ? fitHourlyFactor(samples, 0.5) : 1;
      const cloudFactor =
        cloudDays >= MIN_DAYS ? fitHourlyFactor(cloudSamples, 0.5) : hourFactor;
      return {
        start: hour.start,
        controlKwh,
        hourFactor,
        cloudFactor,
        hourDays,
        cloudDays,
        hourKwh: eligible
          ? Math.min(capacity, controlKwh * hourFactor)
          : controlKwh,
        cloudKwh: eligible
          ? Math.min(capacity, controlKwh * cloudFactor)
          : controlKwh,
      };
    }),
  };
}
