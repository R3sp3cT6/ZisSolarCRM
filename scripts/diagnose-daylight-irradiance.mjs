// After-delivery attribution: substitute satellite GHI only, using the saved plant model and multiplier.
import assert from 'node:assert/strict';
import { db } from '../db/index.ts';
import { localDate, localHour, slotsForDay, validDate } from '../lib/energy.ts';
import { addDays } from '../lib/forecast-model.ts';
import {
  BOUNDED_DAY_AHEAD_SNAPSHOTS,
  dayAheadIssueBounds,
} from '../lib/forecast-day-ahead-sql.ts';
import { satelliteScanOffset } from '../lib/forecast-satellite-nowcast.ts';
import { weatherAdjustedEnergy } from '../lib/forecast-solar.ts';

const [first, last, archiveAsOf] = process.argv.slice(2);
if (
  !validDate(first) ||
  !validDate(last) ||
  first > last ||
  last > addDays(first, 31) ||
  process.argv.length > 5 ||
  (archiveAsOf && !Number.isFinite(Date.parse(archiveAsOf)))
)
  throw Error(
    'Supply first and last delivery dates, up to 32 days, and optionally a satellite receipt cutoff (ISO).',
  );
const end = addDays(last, 1);
const query = async (sql, ...args) =>
  (
    await db()
      .prepare(sql)
      .bind(...args)
      .all()
  ).results;
let owner = process.env.FUSIONSOLAR_OWNER?.trim();
if (!owner) {
  const plants = await query(
    "SELECT owner FROM plants WHERE name='ZIS Solar' LIMIT 2",
  );
  assert.equal(plants.length, 1);
  owner = plants[0].owner;
}
const bounds = [first, end].map((d) => slotsForDay(d)[0].start);
const [runs, points, readings] = await Promise.all([
  query(
    `${BOUNDED_DAY_AHEAD_SNAPSHOTS}
    SELECT s.day,s.model_version,r.payload->'config' AS config,r.payload->'calibration' AS calibration,
      r.payload->'hourlyCalibration' AS multiplier
    FROM day_snapshots s JOIN forecast_runs r ON r.id=s.id ORDER BY s.day->>'date'`,
    owner,
    ...dayAheadIssueBounds(first, end),
  ),
  query(
    `SELECT slot_time::text AS stamp,payload->>'quality' AS quality,(payload->>'ghi')::float8 AS ghi,
    (payload->>'latitude')::float8 AS lat,(payload->>'longitude')::float8 AS lon
    FROM forecast_satellites WHERE owner=? AND slot_time>=?::timestamptz AND slot_time<?::timestamptz
    AND received_at<=?::timestamptz`,
    owner,
    ...bounds,
    archiveAsOf ?? new Date().toISOString(),
  ),
  query(
    'SELECT start,production_kwh FROM readings WHERE owner=? AND start>=? AND start<?',
    owner,
    ...bounds,
  ),
]);
const actuals = new Map(readings.map((r) => [r.start, r.production_kwh]));
const satellite = new Map(points.map((p) => [Date.parse(p.stamp), p]));
// Integrate twelve five-minute midpoint samples. Each needs both 15-minute bounding observations.
function meanGhi(start, config) {
  const firstPoint = satellite.get(start);
  if (!firstPoint || config.latitude == null || config.longitude == null)
    return null;
  const valid = (p) =>
    p &&
    ['good', 'night'].includes(p.quality) &&
    Number.isFinite(p.ghi) &&
    p.ghi >= 0 &&
    p.ghi <= 1500 &&
    Math.abs(p.lat - config.latitude) <= 0.026 &&
    Math.abs(p.lon - config.longitude) <= 0.026 &&
    Math.abs(p.lat - firstPoint.lat) < 1e-5 &&
    Math.abs(p.lon - firstPoint.lon) < 1e-5;
  const offset = satelliteScanOffset(firstPoint.lat, firstPoint.lon) * 1000;
  let sum = 0;
  for (let i = 0; i < 12; i++) {
    const nominal = start + (i + 0.5) * 300000 - offset;
    const before = Math.floor(nominal / 900000) * 900000;
    const a = satellite.get(before),
      b = satellite.get(before + 900000);
    if (!valid(a) || !valid(b)) return null;
    sum += a.ghi + ((b.ghi - a.ghi) * (nominal - before)) / 900000;
  }
  return sum / 12;
}
function score(rows) {
  const actual = rows.reduce((s, r) => s + r.actual, 0);
  const total = (key) =>
    rows.reduce((s, r) => s + Math.abs(r[key] - r.actual), 0);
  const control = total('control'),
    observed = total('observed');
  return {
    hours: rows.length,
    actualKwh: actual,
    controlErrorKwh: control,
    observedGhiErrorKwh: observed,
    controlWapePercent: actual ? (100 * control) / actual : null,
    observedGhiWapePercent: actual ? (100 * observed) / actual : null,
    errorDifferenceKwh: control - observed,
  };
}
const now = Date.now(),
  rows = [];
for (const { day, config, calibration, multiplier, model_version } of runs) {
  for (const h of day.hours) {
    const actual = actuals.get(h.start),
      stamp = Date.parse(h.start),
      hr = localHour(h.start);
    if (
      localDate(h.start) !== day.date ||
      stamp + 3600000 > now ||
      !Number.isFinite(actual) ||
      actual < 0 ||
      !Number.isFinite(h.productionKwh) ||
      h.productionKwh < 0 ||
      !['weather', 'weather-history'].includes(h.productionSource)
    )
      continue;
    const r = {
      date: day.date,
      localHour: hr,
      window: hr >= 9 && hr < 15,
      actual,
      control: h.productionKwh,
      observed: h.productionKwh,
      covered: false,
    };
    rows.push(r);
    if (
      !r.window ||
      model_version !== 'weather-solar-v3.2' ||
      h.productionSource !== 'weather-history' ||
      h.weather?.irradianceKind !== 'modeled-ghi'
    )
      continue;
    const observedGhi = meanGhi(stamp, config);
    if (observedGhi === null) continue;
    const convert = (w) => {
      const base = weatherAdjustedEnergy(w, config, calibration);
      return base === null
        ? null
        : Math.min(
            config.acKw,
            base * (multiplier?.status === 'accepted' ? multiplier.factor : 1),
          );
    };
    const original = convert(h.weather);
    assert.ok(
      original !== null && Math.abs(original - h.productionKwh) < 1e-6,
      'Archived conversion must reproduce official forecast for ' + h.start,
    );
    const substitute = convert({ ...h.weather, irradiance: observedGhi });
    assert.ok(Number.isFinite(substitute));
    r.covered = true;
    r.observed = substitute;
    r.forecastGhi = h.weather.irradiance;
    r.observedGhi = observedGhi;
  }
}
const window = rows.filter((r) => r.window),
  covered = window.filter((r) => r.covered);
const ghiMae = covered.reduce(
  (s, r) => s + Math.abs(r.forecastGhi - r.observedGhi),
  0,
);
console.log(
  JSON.stringify(
    {
      mode: 'diagnostic-after-delivery',
      first,
      last,
      satelliteReceiptCutoff: archiveAsOf ?? null,
      pairedTargetHours: window.length,
      coveredHours: covered.length,
      matched: score(covered),
      monthlyWithOfficialElsewhere: score(rows),
      meanAbsoluteIrradianceDifferenceWm2: covered.length
        ? ghiMae / covered.length
        : null,
      byDate: runs.map(({ day }) => ({
        date: day.date,
        ...score(covered.filter((r) => r.date === day.date)),
      })),
    },
    null,
    2,
  ),
);
