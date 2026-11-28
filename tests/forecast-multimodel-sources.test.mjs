import { test, mock, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
let cache, requests, failRange;
mock.module('../lib/shared-cache.ts', {
  namedExports: {
    cacheRead: async (k) => cache.get(k) ?? null,
    cacheWrite: async (k, v) => cache.set(k, v),
    withCacheLock: async (k, work) => ({ busy: false, value: await work() }),
  },
});
mock.module('../lib/forecast-provider-grib.ts', {
  namedExports: {
    arpegeSolarMessages: () => [],
    decodeProviderSolar: async (raw) => {
      const lead = raw.readUInt32LE();
      return {
        startLead: Math.floor((lead - 1) / 6) * 6,
        endLead: lead,
        value: 100,
        latitude: 41,
        longitude: 21,
      };
    },
  },
});
const { fetchModelSource } =
  await import('../lib/forecast-multimodel-sources.ts');
const now = new Date('2026-10-11T20:00:00Z'),
  config = { latitude: 41.068056, longitude: 21.036111 };
const gfsKey = 'model-source:v1:gfs:41.068056:21.036111:2026-10-12';
async function savedGood() {
  const source = await fetchModelSource('gfs', config, now);
  // Freeze the receipt inside this simulated clock, without changing the run.
  source.fetchedAt = new Date(now.getTime() - 2 * 3600000).toISOString();
  cache.set(gfsKey, { expires: now.getTime() - 1, value: source });
  cache.set(gfsKey + ':last-good', source);
  failRange = true;
  return structuredClone(source);
}
beforeEach(() => {
  cache = new Map();
  requests = [];
  failRange = false;
  mock.method(globalThis, 'fetch', async (url, options) => {
    requests.push(String(url));
    if (String(url).includes('data.gouv.fr'))
      return Response.json({
        resources: [{ url: 'https://untrusted.example/solar.grib2' }],
      });
    if (String(url).endsWith('.idx'))
      return new Response(
        '1:0:d=2026101112:DSWRF:surface:0-1 hour ave fcst:\n2:4:OTHER:surface:\n',
      );
    const raw = Buffer.alloc(4);
    raw.writeUInt32LE(Number(String(url).match(/f(\d{3})$/)[1]));
    assert.equal(options.headers.Range, 'bytes=0-3');
    return new Response(raw, {
      status: failRange ? 200 : 206,
      headers: {
        'content-range': 'bytes 0-3/100',
        'last-modified': 'Sun, 11 Oct 2026 16:00:00 GMT',
      },
    });
  });
});
void test('GFS original hourly fields cover the next local day and cached visitors do not redownload', async () => {
  const source = await fetchModelSource('gfs', config, now);
  assert.equal(source.status, 'ready');
  assert.equal(source.hours.length, 24);
  assert.equal(source.hours[0].start, '2026-10-11T22:00:00.000Z');
  assert.ok(source.hours.every((h) => h.irradiance === 100));
  const count = requests.length;
  assert.deepEqual(await fetchModelSource('gfs', config, now), source);
  assert.equal(requests.length, count);
});
void test('a range ignored by the provider fails closed and is negatively cached', async () => {
  failRange = true;
  const source = await fetchModelSource('gfs', config, now);
  assert.equal(source.status, 'unavailable');
  assert.deepEqual(source.hours, []);
  const count = requests.length;
  await fetchModelSource('gfs', config, now);
  assert.equal(requests.length, count);
});
void test('requesting the evening run bypasses an unexpired morning result or a negative cache entry', async () => {
  const cycle = '2026-10-11T12:00:00.000Z';
  for (const status of ['ready', 'unavailable']) {
    cache.set(gfsKey, {
      expires: +now + 1800000,
      value: { provider: 'gfs', status, runAt: '2026-10-11T06:00:00.000Z' },
    });
    const before = requests.length;
    const fresh = await fetchModelSource('gfs', config, now, cycle);
    assert.equal(fresh.runAt, cycle);
    assert.equal(fresh.status, 'ready');
    assert.ok(requests.length > before);
    const after = requests.length;
    assert.deepEqual(await fetchModelSource('gfs', config, now, cycle), fresh);
    assert.equal(requests.length, after);
  }
});
void test('catalogue resources cannot redirect collection to an arbitrary host', async () => {
  assert.equal(
    (await fetchModelSource('arpege', config, now)).status,
    'unavailable',
  );
  assert.ok(
    requests.every((url) => url.startsWith('https://www.data.gouv.fr/')),
  );
});
void test('failed refresh retains complete recent forecast and original provenance, including repeated failures', async () => {
  const original = await savedGood();
  const result = await fetchModelSource('gfs', config, now);
  assert.deepEqual(result, { ...original, retainedAfterFailure: true });
  const count = requests.length;
  assert.deepEqual(await fetchModelSource('gfs', config, now), result);
  assert.equal(requests.length, count);
  cache.set(gfsKey, {
    expires: 0,
    value: { ...original, status: 'unavailable', hours: [] },
  });
  assert.deepEqual(await fetchModelSource('gfs', config, now), result);
  assert.deepEqual(cache.get(gfsKey + ':last-good'), original);
});
void test('expired, future, wrong-location and incomplete retained sources fail closed', async () => {
  const original = await savedGood();
  for (const patch of [
    { fetchedAt: new Date(now.getTime() - 6 * 3600000).toISOString() },
    { runAt: new Date(now.getTime() - 18 * 3600000).toISOString() },
    { fetchedAt: new Date(now.getTime() + 1000).toISOString() },
    { hours: original.hours.slice(1) },
    {
      hours: original.hours.map((h, i) =>
        i ? h : { ...h, start: '2026-10-10T22:00:00.000Z' },
      ),
    },
    { fields: original.fields.map((f) => ({ ...f, latitude: 42 })) },
    { provider: 'arpege' },
  ]) {
    const value = { ...original, ...patch, retainedAfterFailure: true };
    cache.set(gfsKey, { expires: now.getTime() + 900000, value });
    cache.set(gfsKey + ':last-good', value);
    const result = await fetchModelSource('gfs', config, now);
    assert.equal(result.status, 'unavailable');
    assert.deepEqual(result.hours, []);
  }
});
void test('retention expiry is capped by source age and a successful refresh clears the warning', async () => {
  const original = await savedGood();
  original.fetchedAt = new Date(
    now.getTime() - 6 * 3600000 + 60000,
  ).toISOString();
  // A run cannot be after receipt; use the preceding eligible cycle.
  original.runAt = new Date(now.getTime() - 10 * 3600000).toISOString();
  cache.set(gfsKey, { expires: 0, value: original });
  cache.set(gfsKey + ':last-good', original);
  await fetchModelSource('gfs', config, now);
  assert.equal(cache.get(gfsKey).expires, now.getTime() + 60000);
  cache.set(gfsKey, { expires: 0, value: original });
  failRange = false;
  const fresh = await fetchModelSource('gfs', config, now);
  assert.equal(fresh.status, 'ready');
  assert.equal(fresh.retainedAfterFailure, undefined);
  assert.deepEqual(cache.get(gfsKey + ':last-good'), fresh);
});
