import { writeFileSync } from 'node:fs';
import { db } from '../db/index.ts';
import { slotsForDay, validDate } from '../lib/energy.ts';
import { addDays } from '../lib/forecast-model.ts';
import {
  BOUNDED_DAY_AHEAD_SNAPSHOTS,
  dayAheadIssueBounds,
} from '../lib/forecast-day-ahead-sql.ts';
import { readArchivedIrradianceSources } from '../lib/forecast-daily-factor-sources.ts';
import { selectDaylightIrradianceSources } from '../lib/forecast-daylight-sources.ts';
import { backtestOrigin } from '../lib/forecast-backtest.ts';
import { cloudTransmission } from '../lib/forecast-solar.ts';
import { meanSatelliteGhi } from './mean-satellite-ghi.mjs';
import { satelliteScanOffset } from '../lib/forecast-satellite-nowcast.ts';

const [first, last, file] = process.argv.slice(2);
if (
  !validDate(first) ||
  !validDate(last) ||
  last < first ||
  last > addDays(first, 31) ||
  process.argv.length > 5
)
  throw Error(
    'Supply first and last delivery dates, up to 32 days, and optionally an output JSON path.',
  );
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
  if (plants.length !== 1) throw Error('Expected one ZIS Solar plant');
  owner = plants[0].owner;
}
const historyFrom = addDays(first, -15),
  until = addDays(last, 1);
const bounds = dayAheadIssueBounds(historyFrom, until);
const [editions, archives, points] = await Promise.all([
  query(
    `${BOUNDED_DAY_AHEAD_SNAPSHOTS}
    SELECT s.day,s.model_version AS version,s.issued_at::text AS "issuedAt",r.payload->'config' AS config,
      r.payload->'config'->>'version' AS "configVersion",
      COALESCE(r.inputs->>'recordedAt',r.inputs->>'retrievedAt') AS recorded
    FROM day_snapshots s JOIN forecast_runs r ON r.id=s.id ORDER BY s.day->>'date'`,
    owner,
    ...bounds,
  ),
  readArchivedIrradianceSources(owner, ...bounds),
  query(
    `SELECT slot_time::text AS stamp,payload->>'quality' AS quality,(payload->>'ghi')::float8 AS ghi,
    (payload->>'latitude')::float8 AS lat,(payload->>'longitude')::float8 AS lon,
    payload->>'createdAt' AS created,received_at::text AS received FROM forecast_satellites
    WHERE owner=? AND slot_time>=?::timestamptz AND slot_time<?::timestamptz`,
    owner,
    slotsForDay(historyFrom)[0].start,
    slotsForDay(until)[0].start,
  ),
]);
const validPoints = points
  .map((p) => ({
    ...p,
    time: Date.parse(p.stamp),
    creation: Date.parse(p.created),
    receipt: Date.parse(p.received),
  }))
  .filter(
    (p) =>
      Number.isFinite(p.lat) &&
      Number.isFinite(p.lon) &&
      p.time + satelliteScanOffset(p.lat, p.lon) * 1000 <= p.creation &&
      p.creation <= p.receipt,
  );
const rows = [],
  days = [],
  historical = [];
for (const e of editions) {
  const date = e.day.date;
  const recorded = Date.parse(e.recorded);
  if (
    e.version !== 'weather-solar-v3.2' ||
    !(
      Date.parse(e.issuedAt) <= recorded &&
      recorded <= Date.parse(backtestOrigin(date).originAt)
    )
  )
    continue;
  const scope = { date, issuedAt: e.issuedAt, configVersion: e.configVersion };
  const sources = selectDaylightIrradianceSources(archives, scope);
  // A separately timed shadow could issue after the evening collectors but by the market cutoff.
  const deadlineAt = backtestOrigin(date).originAt;
  const deadlineSources = selectDaylightIrradianceSources(archives, {
    ...scope,
    issuedAt: deadlineAt,
  });
  const providers = Object.keys(sources);
  const provenance = (selected) =>
    Object.fromEntries(
      providers.map((provider) => {
        const s = selected[provider];
        return [
          provider,
          s
            ? {
                id: s.id,
                runAt: s.runAt,
                fetchedAt: s.fetchedAt,
                issuedAt: s.issuedAt,
              }
            : null,
        ];
      }),
    );
  if (date >= first)
    days.push({
      date,
      issuedAt: e.issuedAt,
      recordedAt: e.recorded,
      deadlineAt,
      sources: provenance(sources),
      deadlineSources: provenance(deadlineSources),
    });
  const delivery = [];
  for (const { start, hour } of slotsForDay(date)) {
    if (hour < 9 || hour >= 15) continue;
    const weather = e.day.hours.find((h) => h.start === start)?.weather;
    if (
      weather?.irradianceKind !== 'modeled-ghi' ||
      !Number.isFinite(weather.irradiance) ||
      weather.irradiance < 0 ||
      weather.irradiance > 1800
    )
      continue;
    const officialGhi = weather.irradiance;
    const values = Object.fromEntries(
      providers.map((p) => [p, sources[p]?.hours.get(start) ?? null]),
    );
    const blend = (icon, arpege) =>
      icon === null || arpege === null
        ? officialGhi
        : [officialGhi, icon, arpege].sort((a, b) => a - b)[1];
    const deadlineIcon = deadlineSources.icon?.hours.get(start) ?? null;
    const deadlineArpege = deadlineSources.arpege?.hours.get(start) ?? null;
    const deadlineGfs = deadlineSources.gfs?.hours.get(start) ?? null;
    const metGhi =
      Number.isFinite(weather.clearSkyIrradiance) &&
      Number.isFinite(weather.cloudCover)
        ? weather.clearSkyIrradiance *
          cloudTransmission(Math.max(weather.cloudCover, weather.fogCover ?? 0))
        : null;
    delivery.push({
      date,
      start,
      hour,
      low: weather.cloudLow,
      clear: weather.clearSkyIrradiance,
      officialGhi,
      ...values,
      ghi: blend(values.icon, values.arpege),
      shapeGhi: officialGhi,
      deadlineIcon,
      deadlineArpege,
      deadlineGfs,
      deadlineGhi: blend(deadlineIcon, deadlineArpege),
      metGhi,
    });
  }
  if (delivery.length === 6 && sources.icon && sources.arpege) {
    // Hold the official block energy fixed, including partial blocks at the local window edges.
    const blocks = Map.groupBy(delivery, (r) =>
      Math.floor(Date.parse(r.start) / (3 * 3600000)),
    );
    for (const block of blocks.values()) {
      const official = block.reduce((s, r) => s + r.officialGhi, 0),
        ensemble = block.reduce((s, r) => s + r.ghi, 0);
      if (
        ensemble > 0 &&
        block.every((r) => (r.ghi * official) / ensemble <= 1800)
      ) {
        for (const r of block) r.shapeGhi = (r.ghi * official) / ensemble;
      }
    }
  }
  if (date >= first) {
    const origin = Date.parse(e.issuedAt),
      issueDay = addDays(date, -1),
      from = addDays(issueDay, -14);
    const visible = validPoints.filter((p) => p.creation < origin);
    const recordsByTime = (pts) => new Map(pts.map((p) => [p.time, p]));
    const providerMap = recordsByTime(visible),
      receiptMap = recordsByTime(visible.filter((p) => p.receipt < origin));
    const training = historical
      .filter(
        (h) =>
          h.date >= from &&
          h.date < issueDay &&
          h.configVersion === e.configVersion &&
          Number.isFinite(h.low) &&
          h.clear > 0,
      )
      .map((h) => {
        const when = Date.parse(h.start);
        const observed = meanSatelliteGhi(providerMap, when, e.config);
        const received = meanSatelliteGhi(receiptMap, when, e.config);
        return {
          ...h,
          published: observed === null ? null : (observed - h.ghi) / h.clear,
          received: received === null ? null : (received - h.ghi) / h.clear,
        };
      });
    for (const h of delivery) {
      const neighbors = training.filter(
        (t) =>
          Math.abs(t.hour - h.hour) <= 1 &&
          Number.isFinite(h.low) &&
          t.low >= 50 === h.low >= 50,
      );
      function calibrated(label) {
        const complete = neighbors.filter((t) => t[label] !== null);
        const days = new Set(complete.map((t) => t.date)).size,
          n = complete.length;
        if (days < 5 || !(h.clear > 0)) return { ghi: h.ghi, days, n };
        const sorted = complete.map((t) => t[label]).sort((a, b) => a - b);
        const middle = Math.floor(n / 2);
        const median =
          n % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
        const shift = Math.max(-0.25, Math.min(0.25, median / 2));
        return {
          ghi: Math.max(
            0,
            Math.min(1800, h.clear * 1.5, h.ghi + h.clear * shift),
          ),
          days,
          n,
        };
      }
      const published = calibrated('published'),
        received = calibrated('received');
      Object.assign(h, {
        denseGhi: published.ghi,
        denseDays: published.days,
        denseSamples: published.n,
        denseReceiptGhi: received.ghi,
        denseReceiptDays: received.days,
        denseReceiptSamples: received.n,
      });
    }
    rows.push(...delivery);
  }
  historical.push(
    ...delivery.map((h) => ({ ...h, configVersion: e.configVersion })),
  );
}
const result = {
  version: 'day-ahead-ghi-median-v1',
  first,
  last,
  checkedAt: new Date().toISOString(),
  days,
  rows,
};
if (file) {
  writeFileSync(file, JSON.stringify(result));
  console.log(
    JSON.stringify({
      first,
      last,
      days: days.length,
      rows: rows.length,
      pairedSources: rows.filter((r) => r.icon !== null && r.arpege !== null)
        .length,
    }),
  );
} else console.log(JSON.stringify(result));
