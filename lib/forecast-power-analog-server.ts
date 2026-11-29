import 'server-only';
import { db } from '../db/index';
import { localDate, validDate } from './energy';
import { backtestOrigin } from './forecast-backtest';
import {
  BOUNDED_DAY_AHEAD_SNAPSHOTS,
  dayAheadIssueBounds,
} from './forecast-day-ahead-sql';
import { addDays, type ForecastHour } from './forecast-model';
import { powerAnalogFeatures } from './forecast-power-analog';

type ArchivedDay = {
  id: string;
  date: string;
  issuedAt: string;
  recordedAt: string;
  version: string;
  configVersion: string;
  hours: Pick<ForecastHour, 'start' | 'weather'>[];
};
type FrozenRevision = {
  start: string;
  productionKwh: number | null;
  observedAt: string;
};
type FrozenInputs = {
  id: string;
  issuedAt: string;
  configVersion: string;
  revisions: FrozenRevision[] | null;
};
type Control = {
  controlId: string;
  configVersion: string;
  date: string;
  issuedAt: string;
};

/** Choose the latest nominated snapshot first. Missing/ineligible retained weather
 * cannot be replaced by another edition after seeing the outcome. */
export async function readPowerAnalogWeather(
  owner: string,
  first: string,
  end: string,
) {
  const weather = await db()
    .prepare(`${BOUNDED_DAY_AHEAD_SNAPSHOTS}
    SELECT s.id, s.day->>'date' AS date, s.issued_at::text AS "issuedAt",
      s.model_version AS version, COALESCE(r.inputs->>'recordedAt',r.inputs->>'retrievedAt') AS "recordedAt",
      r.payload->'config'->>'version' AS "configVersion",
      (SELECT jsonb_agg(jsonb_build_object('start',h->'start','weather',h->'weather') ORDER BY h->>'start')
       FROM jsonb_array_elements(s.day->'hours') h) AS hours
    FROM day_snapshots s JOIN forecast_runs r ON r.id=s.id
    WHERE s.day->>'date'>=? AND s.day->>'date'<? AND s.model_version='weather-solar-v3.2'
      AND COALESCE(r.inputs->>'recordedAt',r.inputs->>'retrievedAt')::timestamptz BETWEEN s.issued_at
        AND (((s.day->>'date')::date-1+interval '18 hours') AT TIME ZONE 'UTC') ORDER BY date`)
    .bind(owner, ...dayAheadIssueBounds(first, end), first, end)
    .all<ArchivedDay>();
  return weather.results;
}

/** Resolve ties in the frozen array order. A latest null invalidates an earlier value. */
export async function readPowerAnalogRevisions(
  owner: string,
  controlIds: string[],
) {
  const editions = await db()
    .prepare(`
    SELECT r.id,r.issued_at::text AS "issuedAt",r.payload->'config'->>'version' AS "configVersion", (
      SELECT jsonb_agg(jsonb_build_object('start',v->>'start','productionKwh',v->'productionKwh','observedAt',v->>'observedAt'))
      FROM (SELECT DISTINCT ON (j.v->>'start') j.v
        FROM jsonb_array_elements(CASE WHEN jsonb_typeof(r.inputs->'hourlyCalibrationInputs'->'revisions')='array'
          THEN r.inputs->'hourlyCalibrationInputs'->'revisions' ELSE '[]'::jsonb END) WITH ORDINALITY j(v,n)
        WHERE (j.v->>'observedAt')::timestamptz < r.issued_at
          AND (j.v->>'start')::timestamptz + interval '1 hour' <= (j.v->>'observedAt')::timestamptz
          AND ((j.v->>'start')::timestamptz AT TIME ZONE 'Europe/Skopje')::date < (r.issued_at AT TIME ZONE 'Europe/Skopje')::date
          AND (j.v->>'start')::timestamptz >= r.issued_at - interval '32 days'
        ORDER BY j.v->>'start', (j.v->>'observedAt')::timestamptz DESC, j.n DESC) eligible
    ) AS revisions
    FROM forecast_runs r WHERE r.owner=? AND r.id IN (SELECT jsonb_array_elements_text(?::jsonb))
      AND r.model_version='weather-solar-v3.2' AND r.payload->>'id'=r.id
      AND (r.payload->>'issuedAt')::timestamptz=r.issued_at
      AND COALESCE(r.inputs->>'recordedAt',r.inputs->>'retrievedAt')::timestamptz BETWEEN r.issued_at
        AND (((r.issued_at AT TIME ZONE 'Europe/Skopje')::date+interval '18 hours') AT TIME ZONE 'UTC')
    ORDER BY r.issued_at`)
    .bind(owner, JSON.stringify(controlIds))
    .all<FrozenInputs>();
  return editions.results;
}

function issueBounds(control: Control) {
  const origin = Date.parse(control.issuedAt);
  if (!Number.isFinite(origin) || !control.controlId || !control.configVersion)
    return null;
  const issueDay = localDate(control.issuedAt);
  if (
    control.date !== addDays(issueDay, 1) ||
    origin > Date.parse(backtestOrigin(control.date).originAt)
  )
    return null;
  return { origin, first: addDays(control.date, -30), issueDay };
}

/** Accept the same immutable SQL rows for one date or an entire replay. */
export function preparePowerAnalogHistory(
  control: Control,
  days: ArchivedDay[],
  editions: FrozenInputs[],
) {
  const bounds = issueBounds(control);
  if (!bounds) return null;
  const { origin, first, issueDay } = bounds;
  const current = editions.find((e) => e.id === control.controlId);
  if (
    current?.id !== control.controlId ||
    !current.revisions?.length ||
    current.configVersion !== control.configVersion ||
    Date.parse(current.issuedAt) !== origin
  )
    return null;
  const past = days
    .filter(
      (d) =>
        validDate(d.date) &&
        d.date >= first &&
        d.date < issueDay &&
        d.version === 'weather-solar-v3.2' &&
        d.configVersion === control.configVersion &&
        Number.isFinite(Date.parse(d.issuedAt)) &&
        localDate(d.issuedAt) === addDays(d.date, -1) &&
        Date.parse(d.issuedAt) <= Date.parse(d.recordedAt) &&
        Date.parse(d.recordedAt) <=
          Date.parse(backtestOrigin(d.date).originAt) &&
        Date.parse(d.recordedAt) < origin,
    )
    .map((d) => ({ date: d.date, id: d.id, features: powerAnalogFeatures(d) }));
  if (new Set(past.map((d) => d.date)).size !== past.length) return null;
  const observations = new Map<string, number | null>();
  for (const r of current.revisions) {
    const stamp = Date.parse(r.start),
      received = Date.parse(r.observedAt);
    if (
      !(
        stamp + 3600000 <= received &&
        received < origin &&
        localDate(r.start) < issueDay
      )
    )
      continue;
    if (observations.has(r.start)) return null;
    observations.set(r.start, r.productionKwh);
  }
  return { past, observations };
}

export async function readPowerAnalogHistory(owner: string, control: Control) {
  const bounds = issueBounds(control);
  if (!bounds) return null;
  const [days, editions] = await Promise.all([
    readPowerAnalogWeather(owner, bounds.first, bounds.issueDay),
    readPowerAnalogRevisions(owner, [control.controlId]),
  ]);
  return preparePowerAnalogHistory(control, days, editions);
}
