// Freeze the official editions, the existing hour/cloud replay and the observations on a single cohort.
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import { db } from '../db/index.ts';
import { localDate, localHour, slotsForDay, validDate } from '../lib/energy.ts';
import { addDays } from '../lib/forecast-model.ts';
import {
  BOUNDED_DAY_AHEAD_SNAPSHOTS,
  dayAheadIssueBounds,
} from '../lib/forecast-day-ahead-sql.ts';
import {
  makeParallelCalibration,
  readParallelBaselines,
} from '../lib/forecast-parallel-calibration.ts';
import { meanSatelliteGhi } from './mean-satellite-ghi.mjs';

const [first, last, output] = process.argv.slice(2);
const now = new Date();
if (
  !validDate(first) ||
  !validDate(last) ||
  first > last ||
  last > addDays(first, 31) ||
  last > localDate(now) ||
  !output
)
  throw Error(
    'Supply a completed or current delivery range of up to 32 days and an output path.',
  );
const q = async (sql, ...args) =>
  (
    await db()
      .prepare(sql)
      .bind(...args)
      .all()
  ).results;
const plants = await q(
  "SELECT owner FROM plants WHERE name='ZIS Solar' LIMIT 2",
);
assert.equal(plants.length, 1);
const owner = plants[0].owner,
  end = addDays(last, 1);
const bounds = [first, end].map((d) => slotsForDay(d)[0].start);
const [runs, points, readings] = await Promise.all([
  q(
    `${BOUNDED_DAY_AHEAD_SNAPSHOTS}
    SELECT s.id,s.day,s.model_version AS version,s.issued_at::text AS issued,
      COALESCE(r.inputs->>'recordedAt',r.inputs->>'retrievedAt') AS recorded,
      r.payload->'config' AS config,r.payload->'calibration' AS calibration,
      r.payload->'hourlyCalibration' AS multiplier
    FROM day_snapshots s JOIN forecast_runs r ON r.id=s.id ORDER BY s.day->>'date'`,
    owner,
    ...dayAheadIssueBounds(first, end),
  ),
  q(
    `SELECT slot_time::text AS stamp,payload->>'quality' AS quality,(payload->>'ghi')::float8 AS ghi,
     (payload->>'latitude')::float8 AS lat,(payload->>'longitude')::float8 AS lon
     FROM forecast_satellites WHERE owner=? AND slot_time>=?::timestamptz AND slot_time<?::timestamptz
     AND received_at<=?::timestamptz`,
    owner,
    ...bounds,
    now.toISOString(),
  ),
  q(
    'SELECT start,production_kwh FROM readings WHERE owner=? AND start>=? AND start<?',
    owner,
    ...bounds,
  ),
]);
const metered = new Map(readings.map((x) => [x.start, x.production_kwh]));
const satellite = new Map(points.map((x) => [Date.parse(x.stamp), x]));
const days = [];
for (const run of runs) {
  const issued = new Date(run.issued),
    date = run.day.date;
  const cutoff = Date.parse(addDays(date, -1) + 'T18:00:00Z');
  assert.ok(
    run.version === 'weather-solar-v3.2' &&
      localDate(issued) === addDays(date, -1) &&
      +issued <= Date.parse(run.recorded) &&
      Date.parse(run.recorded) <= cutoff,
  );
  const [history, source] = await Promise.all([
    readParallelBaselines(owner, run.config, issued),
    q(
      "SELECT inputs->'hourlyCalibrationInputs'->'revisions' AS revisions FROM forecast_runs WHERE owner=? AND id=?",
      owner,
      run.id,
    ),
  ]);
  const trial = makeParallelCalibration(
    {
      id: run.id,
      days: [run.day],
      version: run.version,
      config: run.config,
      issuedAt: issued.toISOString(),
    },
    history,
    source[0].revisions,
  );
  assert.equal(trial?.status, 'ready');
  const shadows = new Map(trial.hours.map((h) => [h.start, h]));
  const hours = run.day.hours.map((h) => {
    const paired = shadows.get(h.start);
    assert.equal(h.productionKwh, paired.controlKwh);
    const stamp = Date.parse(h.start),
      local = localHour(h.start);
    const actual =
      stamp + 3600000 <= +now ? (metered.get(h.start) ?? null) : null;
    return {
      start: h.start,
      localHour: local,
      actual,
      official: h.productionKwh,
      source: h.productionSource,
      weather: h.weather,
      cloudKwh: paired.cloudKwh,
      cloudFactor: paired.cloudFactor,
      observedGhi:
        local >= 9 && local < 15 && stamp + 3600000 <= +now
          ? meanSatelliteGhi(satellite, stamp, run.config)
          : null,
    };
  });
  days.push({
    date,
    controlId: run.id,
    issuedAt: issued.toISOString(),
    recordedAt: new Date(run.recorded).toISOString(),
    config: run.config,
    calibration: run.calibration,
    gain: run.multiplier?.status === 'accepted' ? run.multiplier.factor : 1,
    // Keep the original order for tied meter revisions. The source-specific fitting
    // experiment starts with the first downloaded alternative forecast in this export.
    trainingRevisions: source[0].revisions
      .filter(
        (r) =>
          localDate(r.start) >= first &&
          localDate(r.start) < localDate(issued) &&
          localHour(r.start) >= 9 &&
          localHour(r.start) < 15 &&
          Date.parse(r.observedAt) < +issued,
      )
      .map(({ start, productionKwh, observedAt }) => ({
        start,
        productionKwh,
        observedAt,
      })),
    hours,
  });
}
await writeFile(
  output,
  JSON.stringify({ first, last, asOf: now.toISOString(), days }),
);
console.log(
  JSON.stringify({
    first,
    last,
    asOf: now.toISOString(),
    editions: days.length,
    slots: days.reduce((n, d) => n + d.hours.length, 0),
  }),
);
