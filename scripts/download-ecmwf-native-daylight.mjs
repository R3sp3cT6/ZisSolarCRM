// Historical sensitivity experiment. Attribution: ECMWF IFS HRES via Open-Meteo.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { slotsForDay, validDate } from '../lib/energy.ts';
import { addDays } from '../lib/forecast-model.ts';
const [first, last, lat, lon, out] = process.argv.slice(2);
if (
  !validDate(first) ||
  !validDate(last) ||
  first > last ||
  !out ||
  !lat ||
  !lon ||
  !Number.isFinite(+lat) ||
  Math.abs(+lat) > 90 ||
  !Number.isFinite(+lon) ||
  Math.abs(+lon) > 180
)
  throw Error('Supply FIRST_DAY LAST_DAY LATITUDE LONGITUDE OUTPUT_JSON');
const cache = path.join(
  path.dirname(out),
  'ecmwf-native-cache',
  lat + '_' + lon,
);
await mkdir(cache, { recursive: true });
const dates = [];
for (let date = first; date <= last; date = addDays(date, 1)) dates.push(date);
assert.ok(dates.length <= 62);
const DAY = 86400000,
  HOUR = 3600000;
async function one(date) {
  const file = path.join(cache, date + '.json');
  try {
    return JSON.parse(await readFile(file, 'utf8'));
  } catch (e) {
    if (e.code !== 'ENOENT') throw e;
  }
  const runAt = addDays(date, -1) + 'T06:00:00.000Z',
    run = Date.parse(runAt);
  const slots = slotsForDay(date).filter((s) => s.hour >= 9 && s.hour < 15);
  assert.equal(slots.length, 6);
  const hours = (Date.parse(slots.at(-1).end) - run) / HOUR + 1;
  const url = new URL('https://single-runs-api.open-meteo.com/v1/forecast');
  url.search = new URLSearchParams({
    latitude: lat,
    longitude: lon,
    hourly: 'shortwave_radiation',
    models: 'ecmwf_ifs',
    run: runAt.slice(0, 16),
    forecast_hours: String(hours),
    timeformat: 'unixtime',
  }).toString();
  let raw;
  for (let i = 0; i < 3; i++) {
    try {
      const response = await fetch(url, {
        signal: AbortSignal.timeout(45000),
        redirect: 'error',
      });
      if (!response.ok) throw Error('HTTP ' + response.status);
      raw = await response.text();
      break;
    } catch (e) {
      if (i === 2) throw e;
      await delay((i + 1) * 1300);
    }
  }
  const data = JSON.parse(raw);
  assert.equal(data.utc_offset_seconds, 0);
  assert.equal(data.hourly_units.time, 'unixtime');
  assert.equal(data.hourly_units.shortwave_radiation, 'W/m²');
  assert.ok(
    Math.abs(data.latitude - Number(lat)) < 0.15 &&
      Math.abs(data.longitude - Number(lon)) < 0.15,
  );
  assert.equal(data.hourly.time[0] * 1000, run);
  assert.equal(data.hourly.time.length, hours);
  assert.equal(data.hourly.shortwave_radiation.length, hours);
  const values = new Map(
    data.hourly.time.map((s, i) => [
      s * 1000,
      data.hourly.shortwave_radiation[i],
    ]),
  );
  const rows = slots.map((s) => {
    const ghi = values.get(Date.parse(s.end));
    assert.ok(
      Number.isFinite(ghi) &&
        ghi >= 0 &&
        ghi <= 1600 &&
        Date.parse(s.start) - run >= DAY,
    );
    return { start: s.start, ghi, runAt };
  });
  const record = {
    date,
    runAt,
    fetchedAt: new Date().toISOString(),
    source: url.href,
    gridLat: data.latitude,
    gridLon: data.longitude,
    sha256: createHash('sha256').update(raw).digest('hex'),
    rows,
  };
  await writeFile(file, JSON.stringify(record));
  return record;
}
let pos = 0;
const records = [],
  errors = [];
async function worker() {
  while (pos < dates.length) {
    const date = dates[pos++];
    try {
      records.push(await one(date));
      console.log(date + ' ok');
    } catch (e) {
      errors.push({ date, error: e.message });
      console.log(date + ' ' + e.message);
    }
  }
}
await Promise.all([worker(), worker(), worker()]);
records.sort((a, b) => a.date.localeCompare(b.date));
await writeFile(
  out,
  JSON.stringify(
    {
      source: 'ECMWF IFS HRES 9km via Open-Meteo exact Single Runs API',
      model: 'ecmwf_ifs',
      first,
      last,
      runPolicy:
        'Previous local calendar day 06Z. Hourly W/m² forecast was labelled at INTERVAL END in source; output timestamp is inclusive UTC interval start.',
      availability:
        'Historical API receipt is unavailable. Initialization and actual replay retrieval time are preserved.',
      documentation: 'https://open-meteo.com/en/docs/single-runs-api',
      units: 'https://open-meteo.com/en/docs/ecmwf-api',
      errors,
      days: records.map(({ rows: _rows, ...meta }) => meta),
      rows: records.flatMap((d) => d.rows),
    },
    null,
    2,
  ) + '\n',
);
if (errors.length) process.exitCode = 2;
