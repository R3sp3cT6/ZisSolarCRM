import assert from 'node:assert/strict';
import { test } from 'node:test';
import { estimateDayAheadIrradiance } from '../lib/forecast-irradiance-mos.ts';

function hour(day) {
  const date = '2026-11-' + String(day).padStart(2, '0');
  const start = date + 'T10:00:00Z',
    millis = Date.parse(start);
  const issuedAt = new Date(millis - 17 * 3600000).toISOString();
  const stamp = millis + 1800000;
  return {
    start,
    issuedAt,
    recordedAt: issuedAt,
    configVersion: 'plant-1',
    ghi: 300,
    clearSky: 500,
    cloudLow: 80,
    scans: [
      {
        observationTime: stamp,
        createdAt: stamp + 300000,
        receivedAt: stamp + 600000,
        ghi: 200,
      },
    ],
  };
}
const target = hour(12);
test('normalized satellite residual is shrunk by half on five earlier analogue days', () => {
  const days = [1, 2, 3, 4, 5].map(hour);
  assert.deepEqual(estimateDayAheadIrradiance(target, days), {
    ghi: 250,
    applied: true,
    days: 5,
    samples: 5,
  });
  assert.equal(
    estimateDayAheadIrradiance({ ...target, cloudLow: 10 }, days).applied,
    false,
  );
  assert.equal(
    estimateDayAheadIrradiance({ ...target, ghi: 100 }, days).applied,
    false,
  );
  assert.equal(
    estimateDayAheadIrradiance({ ...target, configVersion: 'plant-2' }, days)
      .applied,
    false,
  );
});
test('the nearest genuinely available scan wins, even when the archive was later backfilled', () => {
  const days = [1, 2, 3, 4, 5].map(hour);
  for (const h of days) {
    const original = h.scans[0];
    h.scans = [
      { ...original, ghi: 600, receivedAt: Date.parse(target.issuedAt) },
      {
        ...original,
        observationTime: original.observationTime - 300000,
        ghi: 100,
      },
    ];
  }
  assert.equal(estimateDayAheadIrradiance(target, days).ghi, 200);
  for (const h of days) h.scans[1].receivedAt = Date.parse(target.issuedAt) + 1;
  assert.deepEqual(estimateDayAheadIrradiance(target, days), {
    ghi: 300,
    applied: false,
    days: 0,
    samples: 0,
  });
});
test('samples must be close to midpoint and come from five earlier completed local days', () => {
  const days = [1, 2, 3, 4, 11, 12].map(hour);
  assert.equal(estimateDayAheadIrradiance(target, days).days, 4);
  days.push(hour(5));
  days.at(-1).scans[0].observationTime -= 900001;
  assert.equal(estimateDayAheadIrradiance(target, days).days, 4);
});
