import { test } from 'node:test';
import assert from 'node:assert/strict';
import { slotsForDay } from '../lib/energy.ts';
import { scoreArchivedGfs } from '../scripts/score-evening-gfs.mjs';

const date = '2026-11-29',
  slots = slotsForDay(date);
const source = {
  id: 'multi',
  provider: 'gfs',
  nativeResolutionHours: 1,
  status: 'ready',
  configVersion: 'plant',
  issuedAt: '2026-11-28T17:21:02Z',
  fetchedAt: '2026-11-28T17:21:01Z',
  runAt: '2026-11-28T12:00:00Z',
  hours: slots.map(({ start }) => ({ start, irradiance: 120 })),
};
const trial = {
  date,
  version: 'evening-gfs-hour-cloud-v1',
  configVersion: 'plant',
  controlId: 'official',
  controlIssuedAt: '2026-11-28T17:20:00Z',
  controlRecordedAt: '2026-11-28T17:20:02Z',
  source,
  issuedAt: '2026-11-28T17:25:03Z',
  status: 'ready',
  hours: slots.map(({ start, hour }) => ({
    start,
    controlKwh: 10,
    cloudKwh: 8,
    gfsGhi: hour >= 8 && hour < 16 ? 120 : null,
    candidateKwh: hour >= 8 && hour < 16 ? 7 : 8,
    applied: hour >= 8 && hour < 16,
  })),
};
const edition = {
  id: 'official',
  version: 'weather-solar-v3.2',
  issuedAt: trial.controlIssuedAt,
  recordedAt: trial.controlRecordedAt,
  configVersion: 'plant',
  trialIssuedAt: trial.issuedAt,
  stampMatches: true,
  trial,
  source,
  day: {
    date,
    hours: slots.map(({ start }) => ({
      start,
      productionKwh: 10,
      productionSource: 'weather-history',
    })),
  },
  cloud: {
    date,
    version: 'day-ahead-hour-cloud-v1',
    controlId: 'official',
    status: 'ready',
    hours: trial.hours,
  },
};
const actuals = new Map([
  [slots[7].start, 0],
  [slots[8].start, 9],
  [slots[13].start, null],
  [slots[15].start, 5],
  [slots[16].start, 100],
]);
const now = new Date(slots[16].start);

await test('prospective scores match both controls on every final measured hour, including zero and both shoulders', () => {
  const result = scoreArchivedGfs([edition], actuals, now);
  assert.equal(result.officialMeasuredHours, 3);
  assert.equal(result.all.pairedHours, 3);
  assert.equal(result.all.appliedHours, 2);
  assert.equal(result.all.actualKwh, 14);
  assert.equal(result.all.officialErrorKwh, 16);
  assert.equal(result.all.cloudErrorKwh, 12);
  assert.equal(result.all.gfs09To15ErrorKwh, 12);
  assert.equal(result.all.gfsErrorKwh, 12);
  assert.equal(result.hour08.savedVsCloudKwh, -1);
  assert.equal(result.hour15.savedVsCloudKwh, 1);
  assert.equal(result.hour08.savedVs09To15Kwh, -1);
  assert.equal(result.hour15.savedVs09To15Kwh, 1);
  const future = scoreArchivedGfs(
    [edition],
    actuals,
    new Date('2026-11-28T17:30Z'),
  );
  assert.equal(future.issued.length, 1);
  assert.equal(future.all.gfsWapePercent, null);
});

await test('late, superseded, mismatched or ambiguous source/forecast hours never enter prospective scores', () => {
  const invalid = [
    { ...edition, id: 'superseded' },
    { ...edition, stampMatches: false },
    { ...edition, source: { ...source, nativeResolutionHours: 3 } },
    {
      ...edition,
      trialIssuedAt: '2026-11-28T17:24:59Z',
      trial: { ...trial, issuedAt: '2026-11-28T17:24:59Z' },
    },
    {
      ...edition,
      source: {
        ...source,
        hours: source.hours.filter((h) => h.start !== slots[8].start),
      },
    },
    { ...edition, source: { ...source, fetchedAt: '2026-11-28T17:25:00Z' } },
    {
      ...edition,
      trialIssuedAt: '2026-11-28T18:00:01Z',
      trial: { ...trial, issuedAt: '2026-11-28T18:00:01Z' },
    },
    {
      ...edition,
      trial: { ...trial, hours: [...trial.hours.slice(1), trial.hours[1]] },
    },
    {
      ...edition,
      trial: {
        ...trial,
        hours: trial.hours.map((h, i) =>
          i === 7 ? { ...h, applied: true } : h,
        ),
      },
    },
  ];
  for (const row of invalid) {
    const result = scoreArchivedGfs([row], actuals, now);
    assert.deepEqual(result.rejectedDates, [date]);
    assert.equal(result.all.pairedHours, 0);
    assert.equal(result.officialMeasuredHours, 3);
  }
});

await test('a fallback persists the cloud comparator for every hour and remains visible in coverage', () => {
  const fallback = {
    ...trial,
    issuedAt: '2026-11-28T17:55:05Z',
    status: 'fallback',
    source: null,
    hours: trial.hours.map((h) => ({
      ...h,
      gfsGhi: null,
      candidateKwh: h.cloudKwh,
      applied: false,
    })),
  };
  const result = scoreArchivedGfs(
    [
      {
        ...edition,
        trial: fallback,
        trialIssuedAt: fallback.issuedAt,
        source: null,
      },
    ],
    actuals,
    now,
  );
  assert.equal(result.issued[0].status, 'fallback');
  assert.equal(result.all.pairedHours, 3);
  assert.equal(result.all.appliedHours, 0);
  assert.equal(result.all.savedVsCloudKwh, 0);
  const earlyFallback = { ...fallback, issuedAt: trial.issuedAt };
  assert.equal(
    scoreArchivedGfs(
      [{ ...edition, trial: earlyFallback, source: null }],
      actuals,
      now,
    ).all.pairedHours,
    0,
  );
});
