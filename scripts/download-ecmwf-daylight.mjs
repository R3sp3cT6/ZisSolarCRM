// ECMWF real-time forecasts, CC BY 4.0, https://doi.org/10.21957/open-data.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { createRequire } from 'node:module';
import { setTimeout as delay } from 'node:timers/promises';
import { localDate, slotsForDay, validDate } from '../lib/energy.ts';
import { addDays } from '../lib/forecast-model.ts';
import { hourlyRadiation } from '../lib/forecast-radiation.ts';

const [first, last, latArg, lonArg, output] = process.argv.slice(2);
const config = { latitude: Number(latArg), longitude: Number(lonArg) };
if (
  !validDate(first) ||
  !validDate(last) ||
  first > last ||
  !output ||
  !latArg ||
  !lonArg ||
  Math.abs(config.latitude) > 90 ||
  Math.abs(config.longitude) > 180 ||
  !Number.isFinite(config.latitude) ||
  !Number.isFinite(config.longitude)
)
  throw Error('Supply FIRST_DAY LAST_DAY LATITUDE LONGITUDE OUTPUT_JSON.');
const base = 'https://storage.googleapis.com/ecmwf-open-data';
const require = createRequire(import.meta.url);
const decoder = await require('@meri-imperiumi/eccodes-wasm').createEccodes();
const cache = path.join(
  path.dirname(output),
  'ecmwf-daylight-cache',
  latArg + '_' + lonArg,
);
await mkdir(cache, { recursive: true });
const hour = 3600000;
async function request(url, headers = {}) {
  for (let attempt = 0; ; attempt++) {
    try {
      const response = await fetch(url, {
        headers,
        redirect: 'error',
        signal: AbortSignal.timeout(25000),
      });
      const expectedStatus = headers.Range ? 206 : 200;
      if (
        response.status !== expectedStatus ||
        Number(response.headers.get('content-length')) > 1_000_000
      ) {
        await response.body?.cancel();
        throw Error('Unexpected ECMWF response: HTTP ' + response.status);
      }
      return {
        body: Buffer.from(await response.arrayBuffer()),
        headers: response.headers,
        status: response.status,
      };
    } catch (error) {
      if (attempt >= 3) throw Error(url + ' ' + error.message);
      await delay(600 * 2 ** attempt);
    }
  }
}
async function field(run, lead) {
  const stamp = run.replaceAll(/[-:TZ.]/g, '').slice(0, 10);
  const cacheFile = path.join(cache, stamp + '-' + lead + '.json');
  try {
    return JSON.parse(await readFile(cacheFile, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const stem =
    base +
    '/' +
    stamp.slice(0, 8) +
    '/06z/ifs/0p1/oper/' +
    stamp +
    '0000-' +
    lead +
    'h-oper-fc-sfc';
  const index = await request(stem + '.index');
  assert.ok(Date.parse(index.headers.get('last-modified')) >= Date.parse(run));
  const matches = index.body
    .toString('utf8')
    .trim()
    .split(/\r?\n/)
    .map((s) => JSON.parse(s))
    .filter(
      (row) =>
        row.param === 'ssrd' &&
        row.levtype === 'sfc' &&
        row.type === 'fc' &&
        row.stream === 'oper' &&
        row.date === stamp.slice(0, 8) &&
        row.time === '0600' &&
        Number(row.step) === lead,
    );
  assert.equal(matches.length, 1);
  const { _offset: offset, _length: length } = matches[0];
  assert.ok(
    Number.isSafeInteger(offset) &&
      offset >= 0 &&
      Number.isSafeInteger(length) &&
      length > 5000 &&
      length < 12_000_000,
  );
  const parts = [];
  let lastModified, etag;
  for (let position = 0; position < length; position += 600000) {
    const start = offset + position,
      end = Math.min(start + 599999, offset + length - 1);
    const part = await request(stem + '.grib2', {
      Range: 'bytes=' + start + '-' + end,
    });
    assert.equal(part.status, 206);
    assert.ok(
      part.headers
        .get('content-range')
        ?.startsWith('bytes ' + start + '-' + end + '/'),
    );
    assert.equal(part.body.length, end - start + 1);
    const modified = new Date(part.headers.get('last-modified')).toISOString();
    assert.ok(
      Date.parse(modified) >= Date.parse(run) && part.headers.get('etag'),
    );
    if (lastModified) assert.equal(lastModified, modified);
    if (etag) assert.equal(etag, part.headers.get('etag'));
    lastModified = modified;
    etag = part.headers.get('etag');
    parts.push(part.body);
  }
  const raw = Buffer.concat(parts);
  decoder.writeFile('/ecmwf-source.grib', raw);
  const h = decoder.openGrib('/ecmwf-source.grib');
  try {
    assert.equal(h.getString('shortName'), 'ssrd');
    assert.equal(h.getString('stepType'), 'accum');
    assert.equal(h.getString('units'), 'J m**-2');
    assert.equal(h.getString('gridType'), 'regular_ll');
    assert.equal(h.getLong('startStep'), 0);
    assert.equal(h.getLong('endStep'), lead);
    assert.equal(h.getLong('stepUnits'), 1);
    assert.equal(h.getLong('dataDate'), Number(stamp.slice(0, 8)));
    assert.equal(h.getLong('dataTime'), 600);
    assert.equal(h.getLong('scanningMode'), 0);
    const ni = h.getLong('Ni'),
      nj = h.getLong('Nj'),
      dx = h.getDouble('iDirectionIncrementInDegrees'),
      dy = h.getDouble('jDirectionIncrementInDegrees');
    assert.equal(ni, 3600);
    assert.equal(nj, 1801);
    assert.equal(dx, 0.1);
    assert.equal(dy, 0.1);
    const lat0 = h.getDouble('latitudeOfFirstGridPointInDegrees'),
      lon0 = h.getDouble('longitudeOfFirstGridPointInDegrees');
    const i = Math.round(((config.longitude - lon0 + 360) % 360) / dx) % ni,
      j = Math.round((lat0 - config.latitude) / dy);
    const values = h.getDoubleArray('values');
    assert.equal(values.length, ni * nj);
    const value = values[j * ni + i];
    assert.ok(Number.isFinite(value) && value >= 0 && value < 3e8);
    const result = {
      runAt: run,
      lead,
      accumulatedJm2: value,
      gridLat: lat0 - j * dy,
      gridLon: ((lon0 + i * dx + 540) % 360) - 180,
      url: stem + '.grib2',
      byteRange: [offset, offset + length - 1],
      etag,
      sha256: createHash('sha256').update(raw).digest('hex'),
      lastModified,
      indexModifiedAt: new Date(
        index.headers.get('last-modified'),
      ).toISOString(),
      fetchedAt: new Date().toISOString(),
    };
    await writeFile(cacheFile, JSON.stringify(result));
    return result;
  } finally {
    h.delete();
  }
}
const dates = [];
for (let d = first; d <= last; d = addDays(d, 1)) dates.push(d);
assert.ok(dates.length <= 62);
const days = [];
let position = 0;
async function worker() {
  while (position < dates.length) {
    const date = dates[position++],
      runAt = addDays(date, -1) + 'T06:00:00.000Z',
      run = Date.parse(runAt);
    const target = slotsForDay(date).filter((h) => h.hour >= 9 && h.hour < 15);
    assert.equal(target.length, 6);
    const fromLead =
      3 * Math.floor((Date.parse(target[0].start) - run) / hour / 3);
    const toLead =
      3 * Math.ceil((Date.parse(target.at(-1).end) - run) / hour / 3);
    const fields = [];
    for (let lead = fromLead; lead <= toLead; lead += 3)
      fields.push(await field(runAt, lead));
    const intervals = fields.slice(1).map((f, i) => ({
      start: new Date(run + fields[i].lead * hour).toISOString(),
      end: new Date(run + f.lead * hour).toISOString(),
      value: (f.accumulatedJm2 - fields[i].accumulatedJm2) / (3 * 3600),
    }));
    const byStart = new Map(
      hourlyRadiation(intervals, config).map((r) => [r.start, r.irradiance]),
    );
    const availableAt = new Date(
      Math.max(
        ...fields.flatMap((f) => [
          Date.parse(f.lastModified),
          Date.parse(f.indexModifiedAt),
        ]),
      ),
    ).toISOString();
    assert.ok(Date.parse(availableAt) >= run);
    const rows = target.map((t) => ({
      start: t.start,
      ghi: byStart.get(t.start),
      runAt,
      availableAt,
    }));
    assert.ok(
      rows.every((x) => Number.isFinite(x.ghi) && localDate(x.start) === date),
    );
    days.push({ date, runAt, availableAt, fields, rows });
    console.log(date + ' ' + availableAt + ' ' + rows.length + ' hours');
  }
}
await Promise.all([worker(), worker(), worker()]);
days.sort((a, b) => a.date.localeCompare(b.date));
const result = {
  provider:
    'ECMWF open data, IFS deterministic operational forecast, 0.1° regular grid',
  first,
  last,
  site: config,
  runPolicy:
    '06 UTC on preceding local calendar day; discard when availableAt is later than the official issue',
  availability:
    'availableAt is the latest original public GCS timestamp on both data and inventory across the required fields. fetchedAt is the actual replay retrieval.',
  mapping:
    'Cumulative surface solar radiation downwards, J/m², differenced into original three-hour blocks. Allocate block energy by clear-sky solar geometry to local 09:00–15:00. Each start is an inclusive UTC interval start, ghi is one-hour mean W/m².',
  citation: 'https://doi.org/10.21957/open-data',
  source: 'https://www.ecmwf.int/en/forecasts/datasets/open-data',
  license: 'CC BY 4.0',
  retrievedAt: new Date().toISOString(),
  days: days.map(({ rows: _rows, ...metadata }) => metadata),
  rows: days.flatMap((d) => d.rows),
};
await writeFile(output, JSON.stringify(result, null, 2) + '\n');
