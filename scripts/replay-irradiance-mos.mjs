import { writeFile } from 'node:fs/promises';
import { db } from '../db/index.ts';
import { localDate, localHour, slotsForDay, validDate } from '../lib/energy.ts';
import { addDays } from '../lib/forecast-model.ts';
import {
  BOUNDED_DAY_AHEAD_SNAPSHOTS,
  dayAheadIssueBounds,
} from '../lib/forecast-day-ahead-sql.ts';
import { satelliteScanOffset } from '../lib/forecast-satellite-nowcast.ts';
import {
  estimateDayAheadIrradiance,
  IRRADIANCE_MOS_VERSION,
  IRRADIANCE_MOS_WINDOW_DAYS,
} from '../lib/forecast-irradiance-mos.ts';

const [first, last, out] = process.argv.slice(2);
if (
  !validDate(first) ||
  !validDate(last) ||
  first > last ||
  last > addDays(first, 31) ||
  process.argv.length > 5
)
  throw Error(
    'Supply first and last delivery dates (up to 32 days) and optional local JSON output path.',
  );
const from = addDays(first, -IRRADIANCE_MOS_WINDOW_DAYS - 1),
  until = addDays(last, 1);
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
  if (plants.length !== 1) throw Error('Expected exactly one ZIS Solar plant.');
  owner = plants[0].owner;
}
const [weather, rawScans] = await Promise.all([
  query(
    `${BOUNDED_DAY_AHEAD_SNAPSHOTS}
    SELECT h->>'start' AS start,s.issued_at::text AS "issuedAt",
      COALESCE(r.inputs->>'recordedAt',r.inputs->>'retrievedAt') AS "recordedAt",
      r.payload->'config'->>'version' AS "configVersion",
      (r.payload->'config'->>'latitude')::float8 AS lat,(r.payload->'config'->>'longitude')::float8 AS lon,
      (h->'weather'->>'irradiance')::float8 AS ghi,(h->'weather'->>'cloudLow')::float8 AS "cloudLow",
      (h->'weather'->>'clearSkyIrradiance')::float8 AS "clearSky"
    FROM day_snapshots s JOIN forecast_runs r ON r.id=s.id
    CROSS JOIN LATERAL jsonb_array_elements(s.day->'hours') h
    WHERE s.model_version='weather-solar-v3.2' AND h->>'productionSource'='weather-history'
      AND h->'weather'->>'irradianceKind'='modeled-ghi'
      AND ((h->>'start')::timestamptz AT TIME ZONE 'Europe/Skopje')::date=(s.day->>'date')::date
      AND COALESCE(r.inputs->>'recordedAt',r.inputs->>'retrievedAt')::timestamptz
        BETWEEN s.issued_at AND (((s.day->>'date')::date-1+interval '18 hours') AT TIME ZONE 'UTC')
    ORDER BY h->>'start'`,
    owner,
    ...dayAheadIssueBounds(from, until),
  ),
  query(
    `SELECT slot_time::text AS slot,received_at::text AS received,payload->>'createdAt' AS created,
      (payload->>'latitude')::float8 AS lat,(payload->>'longitude')::float8 AS lon,(payload->>'ghi')::float8 AS ghi
    FROM forecast_satellites WHERE owner=? AND slot_time>=?::timestamptz AND slot_time<?::timestamptz
      AND payload->>'quality'='good' ORDER BY slot_time`,
    owner,
    slotsForDay(from)[0].start,
    slotsForDay(until)[0].start,
  ),
]);
const scansByHour = new Map();
for (const s of rawScans) {
  if (!Number.isFinite(s.lat) || !Number.isFinite(s.lon)) continue;
  const observationTime =
    Date.parse(s.slot) + 1000 * satelliteScanOffset(s.lat, s.lon);
  const hour = Math.floor(observationTime / 3600000) * 3600000;
  const list = scansByHour.get(hour) ?? [];
  list.push({
    observationTime,
    createdAt: Date.parse(s.created),
    receivedAt: Date.parse(s.received),
    ghi: s.ghi,
    lat: s.lat,
    lon: s.lon,
  });
  scansByHour.set(hour, list);
}
const history = weather
  .filter((h) => localHour(h.start) >= 9 && localHour(h.start) < 15)
  .map((h) => {
    const close = (s) =>
      Number.isFinite(h.lat) &&
      Number.isFinite(h.lon) &&
      Math.abs(s.lat - h.lat) <= 0.026 &&
      Math.abs(s.lon - h.lon) <= 0.026;
    return {
      ...h,
      scans: (scansByHour.get(Date.parse(h.start)) ?? []).filter(close),
    };
  });
if (new Set(history.map((h) => h.start)).size !== history.length)
  throw Error('Duplicate forecast interval.');
const rows = history
  .filter((h) => localDate(h.start) >= first)
  .map((target) => {
    const result = estimateDayAheadIrradiance(target, history);
    return {
      start: target.start,
      issuedAt: target.issuedAt,
      baselineGhi: target.ghi,
      ...result,
    };
  });
const report = {
  version: IRRADIANCE_MOS_VERSION,
  first,
  last,
  historyFrom: from,
  trainingHours: history.length,
  archiveGoodScans: rawScans.length,
  appliedHours: rows.filter((r) => r.applied).length,
  rows,
};
if (out) {
  await writeFile(out, JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify({ ...report, rows: rows.length }));
} else console.log(JSON.stringify(report, null, 2));
