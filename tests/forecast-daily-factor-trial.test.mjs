import assert from 'node:assert/strict';
import { test } from 'node:test';
import { slotsForDay } from '../lib/energy.ts';
import { makeDailyFactorTrial } from '../lib/forecast-daily-factor-trial.ts';
import { selectDaylightIrradianceSources } from '../lib/forecast-daylight-sources.ts';

const date = '2026-11-24';
const slots = slotsForDay(date);
const origin = '2026-11-23T17:20:00.000Z';
function forecast() {
  return {
    id: 'control',
    version: 'weather-solar-v3.2',
    issuedAt: origin,
    config: { version: 'site-v1', acKw: 550 },
    hourlyCalibration: { status: 'accepted', factor: 0.7 },
    days: [
      {
        date,
        hours: slots.map(({ start, hour }) => ({
          start,
          productionSource: 'weather-history',
          weather: { irradianceKind: 'modeled-ghi', irradiance: 100 },
          productionKwh:
            hour === 5 ? null : Math.min(550, hour === 12 ? 600 * 0.7 : 280),
          baseProductionKwh: hour === 5 ? null : hour === 12 ? 600 : 400,
        })),
      },
    ],
  };
}
function source(provider, ghi = 115) {
  return {
    provider,
    id: provider + '-prior',
    configVersion: 'site-v1',
    status: 'ready',
    issuedAt: '2026-11-23T12:15:00.000Z',
    runAt: '2026-11-23T06:00:00.000Z',
    fetchedAt: '2026-11-23T12:05:00.000Z',
    hours: slots
      .filter((s) => s.hour >= 9 && s.hour < 15)
      .map((s) => ({ start: s.start, irradiance: ghi })),
  };
}

test('two timely independent sunny sources ease the multiplier, preserving the as-issued control and unmeasured forecasts', () => {
  const input = forecast(),
    original = structuredClone(input);
  const result = makeDailyFactorTrial(input, [
    source('icon'),
    source('arpege'),
  ]);
  assert.ok(result.applied);
  assert.equal(result.candidateFactor, 0.85);
  assert.equal(result.hours[12].candidateKwh, 510);
  assert.equal(result.hours[12].controlKwh, 420);
  assert.equal(result.hours[5].candidateKwh, null);
  assert.deepEqual(input, original);
  input.config.acKw = 490;
  assert.equal(
    makeDailyFactorTrial(input, [source('icon'), source('arpege')]).hours[12]
      .candidateKwh,
    490,
  );
});

test('one cloudy, late, incompatible or incomplete source retains every original hour', () => {
  const input = forecast(),
    weaker = source('arpege', 109);
  const missing = source('arpege');
  missing.hours.pop();
  const duplicate = source('arpege');
  duplicate.hours.push(duplicate.hours[0]);
  for (const alternative of [
    weaker,
    missing,
    duplicate,
    { ...source('arpege'), issuedAt: '2026-11-23T17:20:01Z' },
    { ...source('arpege'), runAt: '2026-11-23T12:08:00Z' },
    { ...source('arpege'), configVersion: 'other-site' },
    { ...source('arpege'), status: 'unavailable' },
  ]) {
    const result = makeDailyFactorTrial(input, [source('icon'), alternative]);
    assert.equal(result.applied, false);
    assert.deepEqual(
      result.hours.map((h) => h.candidateKwh),
      input.days[0].hours.map((h) => h.productionKwh),
    );
  }
});

test('uses latest complete available source, skips non-GFS conversion and editions after cutoff', () => {
  const input = forecast(),
    earlier = source('icon'),
    latest = source('icon', 100),
    incomplete = source('icon');
  latest.issuedAt = '2026-11-23T13:00:00Z';
  latest.id = 'latest';
  incomplete.issuedAt = '2026-11-23T13:10:00Z';
  incomplete.hours.pop();
  const result = makeDailyFactorTrial(input, [
    earlier,
    latest,
    incomplete,
    source('arpege'),
  ]);
  assert.equal(result.icon.id, 'latest');
  assert.equal(result.applied, false);
  input.days[0].hours[8].productionSource = 'weather';
  assert.equal(
    makeDailyFactorTrial(input, [earlier, source('arpege')]).hours[8]
      .candidateKwh,
    280,
  );
  input.issuedAt = '2026-11-23T18:00:00.001Z';
  assert.equal(makeDailyFactorTrial(input, [earlier, source('arpege')]), null);
});

test('a distinct deadline edition may use an evening GFS series that arrived after the original issue', () => {
  const older = source('gfs');
  const evening = {
    ...source('gfs', 220),
    id: 'evening',
    issuedAt: '2026-11-23T17:21:05Z',
    fetchedAt: '2026-11-23T17:21:00Z',
    runAt: '2026-11-23T12:00:00Z',
  };
  const tooLate = {
    ...evening,
    id: 'too-late',
    issuedAt: '2026-11-23T18:00:01Z',
  };
  const select = (issuedAt) =>
    selectDaylightIrradianceSources([older, evening, tooLate], {
      date,
      issuedAt,
      configVersion: 'site-v1',
    });
  assert.equal(select(origin).gfs.id, older.id);
  const candidate = select('2026-11-23T18:00:00Z');
  assert.equal(candidate.gfs.id, evening.id);
  assert.equal(candidate.gfs.hours.get('2026-11-24T08:00:00.000Z'), 220);
  assert.equal(candidate.gfs.hours.size, 6);
  assert.equal(candidate.arpege, null);
});
