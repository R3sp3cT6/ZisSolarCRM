import 'server-only';
import { db } from '../db/index';
import { localDate, slotsForDay, validDate } from './energy';
import type { ForecastConfig } from './forecast-model';
import { fetchSatellitePoint } from './forecast-satellite-server';
import { saveSatellitePoints } from './forecast-satellite-store';

const interval = 15 * 60_000;
export function daylightSatelliteSlots(day: string) {
  if (
    !validDate(day) ||
    new Date(day + 'T12:00:00Z').toISOString().slice(0, 10) !== day
  )
    throw Error('Invalid satellite archive date');
  const hours = slotsForDay(day).filter((h) => h.hour >= 9 && h.hour < 15);
  // The MSG scan at the site trails its nominal slot by up to 15 minutes.
  // Include the preceding scan and the right-hand bracket of the last hour.
  const from = Date.parse(hours[0].start) - interval,
    to = Date.parse(hours.at(-1)!.end);
  return Array.from({ length: (to - from) / interval + 1 }, (_, i) =>
    new Date(from + i * interval).toISOString(),
  );
}

async function storedPoints(owner: string, slots: string[]) {
  return (
    await db()
      .prepare(`SELECT slot_time::text AS slot, payload->>'quality' AS quality,
    (payload->>'latitude')::float8 AS lat,(payload->>'longitude')::float8 AS lon
    FROM forecast_satellites WHERE owner=? AND slot_time BETWEEN ?::timestamptz AND ?::timestamptz`)
      .bind(owner, slots[0], slots.at(-1))
      .all<{ slot: string; quality: string; lat: number; lon: number }>()
  ).results;
}

export async function fillDaylightSatelliteDay(
  owner: string,
  day: string,
  deadline = Date.now() + 150_000,
) {
  const slots = daylightSatelliteSlots(day);
  if (Date.parse(slots.at(-1)!) > Date.now())
    throw Error('Daylight archive window has not ended');
  const [plant, before] = await Promise.all([
    db()
      .prepare('SELECT config FROM forecast_settings WHERE owner=?')
      .bind(owner)
      .first<{ config: ForecastConfig }>(),
    storedPoints(owner, slots),
  ]);
  const config = plant?.config;
  if (
    !config ||
    !Number.isFinite(config.latitude) ||
    !Number.isFinite(config.longitude)
  )
    throw Error('Satellite location is unavailable');
  const occupied = new Set(before.map((p) => new Date(p.slot).toISOString()));
  const missing = slots.filter((slot) => !occupied.has(slot));
  if (
    missing.length &&
    (!process.env.LSA_SAF_USERNAME || !process.env.LSA_SAF_PASSWORD)
  )
    throw Error(
      'Satellite provider credentials are unavailable in this environment',
    );
  let fetched = 0,
    attempted = 0;
  for (let i = 0; i < missing.length && Date.now() < deadline; i += 3) {
    const batch = missing.slice(i, i + 3);
    const pending = await Promise.allSettled(
      batch.map((slot) =>
        fetchSatellitePoint(config, slot.replace(/[-:T]/g, '').slice(0, 12)),
      ),
    );
    const points = pending.flatMap((x) =>
      x.status === 'fulfilled' ? [x.value] : [],
    );
    // Each small batch is durable, including its real fetch time, raw source and digest.
    await saveSatellitePoints(owner, points);
    attempted += batch.length;
    fetched += points.length;
    if (
      pending.some(
        (x) =>
          x.status === 'rejected' &&
          /HTTP (401|403|429)/.test(String(x.reason)),
      )
    )
      break;
  }
  const final = missing.length ? await storedPoints(owner, slots) : before;
  const stored = new Map(final.map((p) => [new Date(p.slot).toISOString(), p]));
  let good = 0,
    rejected = 0,
    wrongCell = 0;
  for (const slot of slots) {
    const p = stored.get(slot);
    if (!p) continue;
    if (
      !Number.isFinite(p.lat) ||
      !Number.isFinite(p.lon) ||
      Math.abs(p.lat - config.latitude!) > 0.026 ||
      Math.abs(p.lon - config.longitude!) > 0.026
    )
      wrongCell++;
    else if (p.quality === 'good' || p.quality === 'night') good++;
    else rejected++;
  }
  return {
    day,
    expected: slots.length,
    previous: occupied.size,
    attempted,
    fetched,
    usable: good,
    rejected,
    wrongCell,
    missing: slots.filter((slot) => !stored.has(slot)),
  };
}

// The evening job handles the current window first, then retries a recent gap.
// Staff can request a specific completed date separately. Bound database reads,
// upstream fan-out and runtime even when the provider is slow.
export async function fillRecentDaylightSatellites(
  owner: string,
  now = new Date(),
) {
  const today = localDate(now),
    origin = Date.parse(today + 'T12:00:00Z');
  const days = Array.from({ length: 7 }, (_, i) =>
    new Date(origin - i * 86400000).toISOString().slice(0, 10),
  );
  const eligible = days.filter(
    (d) => Date.parse(daylightSatelliteSlots(d).at(-1)!) <= +now,
  );
  const oldestSlot = daylightSatelliteSlots(eligible.at(-1)!)[0],
    latestSlot = daylightSatelliteSlots(eligible[0]).at(-1)!;
  const existing = (
    await db()
      .prepare(
        'SELECT slot_time::text AS slot FROM forecast_satellites WHERE owner=? AND slot_time BETWEEN ?::timestamptz AND ?::timestamptz',
      )
      .bind(owner, oldestSlot, latestSlot)
      .all<{ slot: string }>()
  ).results;
  const stamps = new Set(existing.map((r) => new Date(r.slot).toISOString()));
  const pending = eligible.filter((d) =>
    daylightSatelliteSlots(d).some((s) => !stamps.has(s)),
  );
  const deadline = Date.now() + 200_000,
    results = [];
  for (const day of pending.slice(0, 2)) {
    if (Date.now() + 15_000 > deadline) break;
    results.push(await fillDaylightSatelliteDay(owner, day, deadline));
  }
  return results;
}
