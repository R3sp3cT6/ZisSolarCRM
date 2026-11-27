import { test } from 'node:test';
import assert from 'node:assert/strict';
import { scoreParallelEditions } from '../lib/forecast-parallel-score.ts';
import { PARALLEL_CALIBRATION_VERSION } from '../lib/forecast-parallel-calibration.ts';

const date = '2026-11-18';
const starts = [8, 9, 10, 11, 12].map(
  (h) => date + 'T' + String(h).padStart(2, '0') + ':00:00.000Z',
);
const hours = starts.map((start, i) => ({
  start,
  productionKwh: [100, 0, 60, 20, 500][i],
  productionSource: 'weather-history',
}));
const trial = {
  controlId: 'official',
  date,
  version: PARALLEL_CALIBRATION_VERSION,
  status: 'ready',
  hours: hours.map((h) => ({
    start: h.start,
    controlKwh: h.productionKwh,
    hourKwh: h.productionKwh * 0.8,
    cloudKwh: h.productionKwh * 0.7,
  })),
};
const edition = {
  id: 'official',
  issuedAt: '2026-11-17T17:20:00Z',
  recordedAt: '2026-11-17T17:21:00Z',
  date,
  hours,
  trial,
};
const actuals = new Map(starts.map((s, i) => [s, [60, 0, null, 30, 100][i]]));
const now = new Date('2026-11-18T12:45:00Z');

test('parallel scores compare all three on the same final observations, keeping real zeros', () => {
  const result = scoreParallelEditions([edition], actuals, now);
  assert.equal(result.officialMeasuredHours, 3);
  assert.equal(result.pairedHours, 3);
  assert.equal(result.actualKwh, 90);
  assert.equal(result.official.absoluteErrorKwh, 50);
  assert.equal(result.hour.absoluteErrorKwh, 34);
  assert.equal(result.hourAndCloud.absoluteErrorKwh, 26);
  assert.equal(result.hourAndCloud.wapePercent, (100 * 26) / 90);
});

test('archived scoring guards issuance, control identity, duplicate hours and incomplete candidates', () => {
  for (const altered of [
    { ...edition, recordedAt: '2026-11-17T18:00:01Z' },
    { ...edition, trial: { ...trial, controlId: 'other' } },
    {
      ...edition,
      trial: { ...trial, hours: [...trial.hours, trial.hours[0]] },
    },
    { ...edition, trial: { ...trial, status: 'unavailable' } },
  ]) {
    const score = scoreParallelEditions([altered], actuals, now);
    assert.equal(score.pairedHours, 0);
    assert.equal(score.officialMeasuredHours, 3);
    assert.equal(score.hourAndCloud.wapePercent, null);
  }
  const partial = {
    ...trial,
    hours: trial.hours.map((h, i) => (i === 0 ? { ...h, cloudKwh: null } : h)),
  };
  assert.equal(
    scoreParallelEditions([{ ...edition, trial: partial }], actuals, now)
      .pairedHours,
    2,
  );
});
