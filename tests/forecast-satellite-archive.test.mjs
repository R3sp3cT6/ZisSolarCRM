import { after, beforeEach, mock, test } from 'node:test';
import assert from 'node:assert/strict';
const config = { latitude: 41.068056, longitude: 21.036111 };
const records = new Map();
const calls = [];
let missOnce;
const key = (k) => k.replace(/[-:T]/g, '').slice(0, 12);
mock.module('../db/index.ts', {
  namedExports: {
    db: () => ({
      prepare(sql) {
        return {
          bind(owner, start, end) {
            assert.equal(owner, 'plant');
            return {
              first: async () => ({ config }),
              all: async () => ({
                results: [...records.values()]
                  .filter((p) => p.slotTime >= start && p.slotTime <= end)
                  .map((p) => ({
                    slot: p.slotTime,
                    lat: p.latitude,
                    lon: p.longitude,
                    quality: p.quality,
                  })),
              }),
              run: async () => {
                assert.match(sql, /ON CONFLICT\(owner,slot_time\) DO NOTHING/);
                for (const p of JSON.parse(start))
                  if (!records.has(p.slotTime)) records.set(p.slotTime, p);
              },
            };
          },
        };
      },
    }),
  },
});
const fetchedAt = '2026-11-27T20:35:00.000Z';
mock.module('../lib/forecast-satellite-server.ts', {
  namedExports: {
    fetchSatellitePoint: async (c, stamp) => {
      assert.deepEqual(c, config);
      calls.push(stamp);
      if (stamp === missOnce) {
        missOnce = null;
        throw Error('Satellite HTTP 503');
      }
      return {
        slotTime: stamp.replace(
          /^(\d{4})(\d\d)(\d\d)(\d\d)(\d\d)$/,
          '$1-$2-$3T$4:$5:00.000Z',
        ),
        receivedAt: fetchedAt,
        quality: 'good',
        latitude: 41.050003,
        longitude: 21.050003,
        ghi: 215.4,
      };
    },
  },
});
const {
  daylightSatelliteSlots,
  fillDaylightSatelliteDay,
  fillRecentDaylightSatellites,
} = await import('../lib/forecast-satellite-archive.ts');
const envKeys = ['LSA_SAF_USERNAME', 'LSA_SAF_PASSWORD'];
const original = envKeys.map((k) => process.env[k]);
beforeEach(() => {
  records.clear();
  calls.length = 0;
  missOnce = null;
  for (const key of envKeys) process.env[key] = 'fixture';
});
after(() => {
  for (const [i, k] of envKeys.entries())
    if (original[i] === undefined) delete process.env[k];
    else process.env[k] = original[i];
});
const seed = (slot, quality = 'good') =>
  records.set(slot, {
    slotTime: slot,
    quality,
    ghi: quality === 'good' ? 100 : null,
    latitude: 41.050003,
    longitude: 21.050003,
    receivedAt: slot,
  });
test('the six local hours have both 15-minute brackets on winter and summer clock changes', () => {
  for (const [day, end] of [
    ['2026-03-29', 13],
    ['2026-10-25', 14],
    ['2026-11-27', 14],
  ]) {
    const s = daylightSatelliteSlots(day);
    assert.equal(s.length, 26);
    assert.equal(s[0], day + 'T0' + (end - 7) + ':45:00.000Z');
    assert.equal(s.at(-1), day + 'T' + end + ':00:00.000Z');
  }
  assert.throws(() => daylightSatelliteSlots('2026-02-31'));
});
test('backfill durably adds successful frames, retries gaps, and preserves existing receipts and quality', async () => {
  const slots = daylightSatelliteSlots('2026-11-08');
  seed(slots[0], 'rejected');
  const original = records.get(slots[0]);
  missOnce = key(slots[3]);
  const first = await fillDaylightSatelliteDay('plant', '2026-11-08');
  assert.equal(first.attempted, 25);
  assert.equal(first.fetched, 24);
  assert.equal(first.rejected, 1);
  assert.deepEqual(first.missing, [slots[3]]);
  assert.strictEqual(records.get(slots[0]), original);
  assert.equal(records.get(slots[1]).receivedAt, fetchedAt);
  calls.length = 0;
  const retried = await fillDaylightSatelliteDay('plant', '2026-11-08');
  assert.deepEqual(calls, [key(slots[3])]);
  assert.deepEqual(retried.missing, []);
  assert.equal(retried.usable, 25);
  delete process.env.LSA_SAF_PASSWORD;
  assert.equal(
    (await fillDaylightSatelliteDay('plant', '2026-11-08')).attempted,
    0,
  );
  await assert.rejects(
    fillDaylightSatelliteDay('plant', '2099-01-01'),
    /not ended/,
  );
});
test('recurring catch-up skips completed recent dates and only retrieves holes in past local windows', async () => {
  const target = '2026-11-22',
    stamp = daylightSatelliteSlots(target)[8];
  for (let i = 18; i <= 24; i++) {
    const slots = daylightSatelliteSlots('2026-11-' + i);
    for (const s of slots) if (s !== stamp) seed(s);
  }
  const result = await fillRecentDaylightSatellites(
    'plant',
    new Date('2026-11-24T16:45Z'),
  );
  assert.deepEqual(
    result.map((r) => r.day),
    [target],
  );
  assert.deepEqual(calls, [key(stamp)]);
});
