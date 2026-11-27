import 'server-only';
import { db } from '../db/index';
import { localDate, slotsForDay } from './energy';
import { backtestOrigin } from './forecast-backtest';
import { DAY_AHEAD_SNAPSHOTS_SQL } from './forecast-day-ahead-sql';
import {
  calibrateHourly,
  emptyHourlyCalibration,
  type CalibrationPrediction,
  type CalibrationRevision,
} from './forecast-hourly-calibration';
import {
  addDays,
  type ForecastConfig,
  type ForecastPayload,
} from './forecast-model';

export const EVENING_CALIBRATION_VERSION = 'evening-gfs-calibration-v1';
const CONTROL_VERSION = 'weather-solar-v3.2';

// Issue bounds cover [first delivery day - 1, end delivery day - 1) in Resen.
const BOUNDED_SNAPSHOTS = `WITH runs AS (
  SELECT id, issued_at, model_version, payload FROM forecast_runs
  WHERE owner=? AND issued_at>=?::timestamptz AND issued_at<?::timestamptz
), ${DAY_AHEAD_SNAPSHOTS_SQL}`;

function issueBounds(firstDeliveryDay: string, endDeliveryDay: string) {
  return [firstDeliveryDay, endDeliveryDay].map(
    (day) => slotsForDay(addDays(day, -1))[0].start,
  );
}

type EveningBaseline = CalibrationPrediction & { runId: string };

export async function readEveningBaselines(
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
      .prepare(`${BOUNDED_SNAPSHOTS}
      SELECT s.id AS "runId", s.issued_at::text AS "originAt", 'prospective' AS source,
        h->>'start' AS start, (h->>'baseProductionKwh')::double precision AS "baseKwh"
      FROM day_snapshots s JOIN forecast_runs r ON r.id=s.id
      CROSS JOIN LATERAL jsonb_array_elements(s.day->'hours') h
      WHERE s.model_version=? AND r.payload->'config'->>'version'=?
        AND COALESCE(r.inputs->>'recordedAt',r.inputs->>'retrievedAt')::timestamptz
            BETWEEN s.issued_at AND (((s.day->>'date')::date-1+interval '18 hours') AT TIME ZONE 'UTC')
        AND h->>'productionSource'='weather-history'
        AND h->'weather'->>'irradianceKind'='modeled-ghi'
        AND h->>'baseProductionKwh' IS NOT NULL
        AND ((h->>'start')::timestamptz AT TIME ZONE 'Europe/Skopje')::date=(s.day->>'date')::date
      ORDER BY h->>'start'`)
      .bind(
        owner,
        ...issueBounds(addDays(today, -30), today),
        CONTROL_VERSION,
        config.version,
      )
      .all<EveningBaseline>();
    return rows.results;
  } catch {
    return null;
  }
}

export function makeEveningCandidate(
  forecast: ForecastPayload,
  predictions: EveningBaseline[] | null,
  revisions: CalibrationRevision[] | null,
) {
  const day = forecast.days[0];
  const origin = new Date(forecast.issuedAt);
  if (
    !day ||
    forecast.version !== CONTROL_VERSION ||
    forecast.config.acKw === null ||
    day.date !== addDays(localDate(origin), 1) ||
    origin.getTime() > Date.parse(backtestOrigin(day.date).originAt)
  )
    return null;
  const calibration =
    predictions && revisions
      ? calibrateHourly(predictions, revisions, origin, forecast.config.acKw)
      : { ...emptyHourlyCalibration(origin), status: 'unavailable' as const };
  return {
    version: EVENING_CALIBRATION_VERSION,
    controlId: forecast.id,
    date: day.date,
    calibration,
    // The run IDs identify the immutable uncorrected baselines. The exact measurement
    // revisions are already preserved in this same archive record's hourlyCalibrationInputs.
    baselineRunIds: [...new Set((predictions ?? []).map((p) => p.runId))],
    hours: day.hours.map((hour) => {
      const eligible =
        hour.productionSource === 'weather-history' &&
        hour.weather?.irradianceKind === 'modeled-ghi' &&
        hour.baseProductionKwh != null &&
        Number.isFinite(hour.baseProductionKwh) &&
        hour.baseProductionKwh >= 0 &&
        hour.productionKwh !== null;
      const candidateKwh =
        calibration.status === 'accepted' && eligible
          ? Math.min(
              forecast.config.acKw!,
              hour.baseProductionKwh! * calibration.factor,
            )
          : hour.productionKwh;
      return {
        start: hour.start,
        controlKwh: hour.productionKwh,
        candidateKwh,
      };
    }),
  };
}

type EveningOutcome = {
  start: string;
  date: string;
  hasCandidate: boolean;
  controlKwh: number | null;
  candidateKwh: number | null;
  actualKwh: number | null;
};

export async function readEveningOutcomes(
  owner: string,
  from: string,
  to: string,
) {
  return (
    await db()
      .prepare(`${BOUNDED_SNAPSHOTS}, snapshots AS (
    SELECT s.*, CASE WHEN r.inputs->'eveningCalibration'->>'version'=?
        AND r.inputs->'eveningCalibration'->>'controlId'=s.id
        AND r.inputs->'eveningCalibration'->>'date'=s.day->>'date'
        AND (r.inputs->>'recordedAt')::timestamptz BETWEEN s.issued_at
          AND (((s.day->>'date')::date-1+interval '18 hours') AT TIME ZONE 'UTC')
      THEN r.inputs->'eveningCalibration' END AS trial
    FROM day_snapshots s JOIN forecast_runs r ON r.id=s.id
  )
  SELECT s.day->>'date' AS date, h->>'start' AS start, s.trial IS NOT NULL AS "hasCandidate",
    CASE WHEN h->>'productionSource' IN ('weather','weather-history')
      THEN (h->>'productionKwh')::double precision END AS "controlKwh",
    (e->>'candidateKwh')::double precision AS "candidateKwh", a.production_kwh AS "actualKwh"
  FROM snapshots s CROSS JOIN LATERAL jsonb_array_elements(s.day->'hours') h
  LEFT JOIN LATERAL jsonb_array_elements(s.trial->'hours') e ON e->>'start'=h->>'start'
    AND e->>'controlKwh'=h->>'productionKwh'
  LEFT JOIN readings a ON a.start=h->>'start' AND a.owner=?
  WHERE ((h->>'start')::timestamptz AT TIME ZONE 'Europe/Skopje')::date=(s.day->>'date')::date
  ORDER BY h->>'start'`)
      .bind(owner, ...issueBounds(from, to), EVENING_CALIBRATION_VERSION, owner)
      .all<EveningOutcome>()
  ).results;
}

const known = (value: number | null): value is number =>
  value !== null && Number.isFinite(value) && value >= 0;

export function scoreEveningOutcomes(rows: EveningOutcome[], now: Date) {
  const completed = rows.filter(
    (r) => Date.parse(r.start) + 3600000 <= now.getTime(),
  );
  let controlError = 0,
    candidateError = 0,
    actualKwh = 0,
    pairedHours = 0,
    changedHours = 0;
  for (const r of completed) {
    if (
      !r.hasCandidate ||
      !known(r.actualKwh) ||
      !known(r.controlKwh) ||
      !known(r.candidateKwh)
    )
      continue;
    pairedHours++;
    actualKwh += r.actualKwh;
    if (r.controlKwh !== r.candidateKwh) changedHours++;
    controlError += Math.abs(r.controlKwh - r.actualKwh);
    candidateError += Math.abs(r.candidateKwh - r.actualKwh);
  }
  return {
    issuedDays: new Set(completed.map((r) => r.date)).size,
    candidateDays: new Set(
      completed.filter((r) => r.hasCandidate).map((r) => r.date),
    ).size,
    officialMeasuredHours: completed.filter(
      (r) => known(r.actualKwh) && known(r.controlKwh),
    ).length,
    pairedHours,
    changedHours,
    actualKwh,
    controlWapePercent: actualKwh > 0 ? (100 * controlError) / actualKwh : null,
    candidateWapePercent:
      actualKwh > 0 ? (100 * candidateError) / actualKwh : null,
  };
}
