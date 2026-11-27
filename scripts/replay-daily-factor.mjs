import { db } from '../db/index.ts';
import { localDate, slotsForDay, validDate } from '../lib/energy.ts';
import { backtestOrigin } from '../lib/forecast-backtest.ts';
import {
  BOUNDED_DAY_AHEAD_SNAPSHOTS,
  dayAheadIssueBounds,
} from '../lib/forecast-day-ahead-sql.ts';
import {
  makeDailyFactorTrial,
  DAILY_FACTOR_TRIAL_VERSION,
} from '../lib/forecast-daily-factor-trial.ts';
import { readDailyFactorSources } from '../lib/forecast-daily-factor-sources.ts';

const month = process.argv[2],
  first = month + '-01';
if (!validDate(first) || process.argv.length !== 3)
  throw Error('Supply a delivery month in YYYY-MM format.');
const after = new Date(first + 'T12:00:00Z');
after.setUTCMonth(after.getUTCMonth() + 1);
const next = localDate(after),
  now = new Date();
const query = async (sql, ...params) =>
  (
    await db()
      .prepare(sql)
      .bind(...params)
      .all()
  ).results;
let owner = process.env.FUSIONSOLAR_OWNER?.trim();
if (!owner) {
  const plants = await query(
    "SELECT owner FROM plants WHERE name='ZIS Solar' LIMIT 2",
  );
  if (plants.length !== 1) throw Error('Expected exactly one ZIS Solar plant.');
  owner = plants[0].owner;
}
const [from, end] = dayAheadIssueBounds(first, next);
const [editions, sources, readings] = await Promise.all([
  query(
    `${BOUNDED_DAY_AHEAD_SNAPSHOTS}
    SELECT s.id,s.model_version AS version,s.issued_at::text AS "issuedAt",r.payload->'config' AS config,
      r.payload->'hourlyCalibration' AS "hourlyCalibration",s.day,
      COALESCE(r.inputs->>'recordedAt',r.inputs->>'retrievedAt') AS recorded
    FROM day_snapshots s JOIN forecast_runs r ON s.id=r.id ORDER BY s.day->>'date'`,
    owner,
    from,
    end,
  ),
  readDailyFactorSources(owner, from, end),
  query(
    `SELECT start, production_kwh AS actual FROM readings
    WHERE owner=? AND start>=? AND start<? AND production_kwh>=0
      AND start::timestamptz+interval '1 hour'<=?::timestamptz`,
    owner,
    slotsForDay(first)[0].start,
    slotsForDay(next)[0].start,
    now.toISOString(),
  ),
]);
const actual = new Map(readings.map((r) => [r.start, r.actual]));
const measured = [],
  dates = [];
for (const edition of editions) {
  const day = edition.day;
  if (day.date > localDate(now)) continue;
  const trial = makeDailyFactorTrial({ ...edition, days: [day] }, sources);
  const cutoff = Date.parse(backtestOrigin(day.date).originAt);
  const recorded = Date.parse(edition.recorded);
  // The official edition still enters the score if it was not timely enough for the trial.
  const validArchive =
    Date.parse(edition.issuedAt) <= recorded && recorded <= cutoff;
  const predictions = new Map(
    validArchive && trial
      ? trial.hours.map((h) => [h.start, h.candidateKwh])
      : [],
  );
  const covered =
    validArchive &&
    trial?.icon != null &&
    trial?.arpege != null &&
    trial.officialWhM2 > 0;
  const subset = [];
  for (const hour of day.hours) {
    if (
      !actual.has(hour.start) ||
      localDate(hour.start) !== day.date ||
      !['weather', 'weather-history'].includes(hour.productionSource) ||
      !Number.isFinite(hour.productionKwh) ||
      hour.productionKwh < 0
    )
      continue;
    const a = actual.get(hour.start),
      control = hour.productionKwh,
      candidate = predictions.get(hour.start) ?? control;
    const row = {
      date: day.date,
      actual: a,
      control,
      base: hour.baseProductionKwh,
      candidate,
    };
    measured.push(row);
    subset.push(row);
  }
  dates.push({
    date: day.date,
    paired: subset.length,
    covered,
    applied: validArchive && trial?.applied === true,
    officialWhM2: trial?.officialWhM2,
    iconWhM2: trial?.icon?.irradiationWhM2,
    arpegeWhM2: trial?.arpege?.irradiationWhM2,
    factor: trial?.controlFactor,
    candidateFactor: validArchive
      ? trial?.candidateFactor
      : trial?.controlFactor,
    score: score(subset),
  });
}
function score(rows) {
  const a = rows.reduce((s, r) => s + r.actual, 0);
  const metric = (k) => {
    const usable = rows.filter((r) => Number.isFinite(r[k]) && r[k] >= 0);
    const absolute = usable.reduce((s, r) => s + Math.abs(r[k] - r.actual), 0);
    const pairedActual = usable.reduce((s, r) => s + r.actual, 0);
    return {
      hours: usable.length,
      absoluteKwh: absolute,
      wape: pairedActual > 0 ? (absolute / pairedActual) * 100 : null,
    };
  };
  return {
    hours: rows.length,
    actualKwh: a,
    changed: rows.filter((r) => r.control !== r.candidate).length,
    control: metric('control'),
    candidate: metric('candidate'),
    base: metric('base'),
  };
}
const blocks = [
  [1, 7],
  [8, 14],
  [15, 20],
  [21, 27],
  [28, 31],
]
  .map(([lo, hi]) => ({
    from: lo,
    to: hi,
    ...score(
      measured.filter(
        (r) => +r.date.slice(-2) >= lo && +r.date.slice(-2) <= hi,
      ),
    ),
  }))
  .filter((b) => b.hours);
console.log(
  JSON.stringify(
    {
      version: DAILY_FACTOR_TRIAL_VERSION,
      month,
      checkedAt: now.toISOString(),
      overall: score(measured),
      coveredDays: dates.filter((d) => d.covered).length,
      appliedDays: dates.filter((d) => d.applied).length,
      blocks,
      dates,
    },
    null,
    2,
  ),
);
