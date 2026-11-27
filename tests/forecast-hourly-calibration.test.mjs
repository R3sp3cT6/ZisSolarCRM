import { test } from 'node:test';
import assert from 'node:assert/strict';
import { slotsForDay } from '../lib/energy.ts';
import {
  addDays,
  makeForecast,
  defaultForecastConfig,
} from '../lib/forecast-model.ts';
import { clearSkyIrradiance } from '../lib/forecast-solar.ts';
import {
  calibrateHourly,
  fitHourlyFactor,
} from '../lib/forecast-hourly-calibration.ts';
import {
  makeEveningCandidate,
  scoreEveningOutcomes,
} from '../lib/forecast-evening-calibration.ts';
import { makeParallelCalibration } from '../lib/forecast-parallel-calibration.ts';

function fixture(actualFactor = 0.8) {
  const predictions = [],
    revisions = [];
  for (let i = 0; i < 12; i++) {
    const day = addDays('2026-09-20', i);
    for (const s of slotsForDay(day)) {
      const base = s.hour >= 7 && s.hour < 19 ? 100 : 0;
      predictions.push({
        start: s.start,
        baseKwh: base,
        originAt: addDays(day, -1) + 'T18:00:00Z',
        source: 'historical',
      });
      revisions.push({
        start: s.start,
        productionKwh: base * actualFactor,
        observedAt: new Date(Date.parse(s.start) + 2 * 3600000).toISOString(),
      });
    }
  }
  return { predictions, revisions, now: new Date('2026-10-03T08:00:00Z') };
}
test('L1 calibration minimizes hourly absolute error rather than matching the daily sum', () => {
  const pairs = [
    { baseKwh: 100, actual: 70 },
    { baseKwh: 100, actual: 70 },
    { baseKwh: 100, actual: 200 },
  ];
  assert.equal(fitHourlyFactor(pairs), 0.7);
  assert.notEqual(fitHourlyFactor(pairs), 340 / 300);
  assert.equal(fitHourlyFactor([{ baseKwh: 10, actual: 1000 }]), 1.3);
  assert.equal(fitHourlyFactor([]), 1);
});
test('chronological validation accepts a persistent bias and rejects a harmful correction', () => {
  const x = fixture();
  const c = calibrateHourly(x.predictions, x.revisions, x.now);
  assert.equal(c.status, 'accepted');
  assert.equal(c.factor, 0.8);
  assert.equal(c.validation.baselineWape, 25);
  assert.equal(c.validation.candidateWape, 0);
  assert.equal(c.source, 'historical');
  const changed = x.revisions.map((r) => ({
    ...r,
    productionKwh:
      r.start >= '2026-09-25T00:00:00Z' && r.productionKwh
        ? 100
        : r.productionKwh,
  }));
  assert.equal(
    calibrateHourly(x.predictions, changed, x.now).status,
    'rejected',
  );
});
test('missing daylight, short history and unfinished days cannot approve calibration', () => {
  const x = fixture();
  assert.equal(
    calibrateHourly(x.predictions.slice(0, 48), x.revisions, x.now).status,
    'insufficient',
  );
  const missing = x.revisions.filter((r) => !r.start.includes('T10:00'));
  assert.equal(calibrateHourly(x.predictions, missing, x.now).trainingHours, 0);
  const future = x.predictions.map((p) => ({
    ...p,
    start: p.start.replace('2026-09', '2027-09'),
  }));
  assert.equal(calibrateHourly(future, x.revisions, x.now).factor, 1);
});
test('late measurement revisions never leak into earlier fold fitting or earlier issued models', () => {
  const x = fixture();
  const c = calibrateHourly(x.predictions, x.revisions, x.now);
  const late = x.revisions.map((r) => ({
    ...r,
    productionKwh: 900,
    observedAt: '2026-10-04T00:00:00Z',
  }));
  assert.deepEqual(
    calibrateHourly(x.predictions, [...x.revisions, ...late], x.now),
    c,
  );
  const earlier = x.revisions.map((r) => ({
    ...r,
    productionKwh: r.productionKwh ? 90 : 0,
    observedAt: '2026-10-02T23:00:00Z',
  }));
  const revised = calibrateHourly(
    x.predictions,
    [...x.revisions, ...earlier],
    x.now,
  );
  assert.equal(revised.candidateFactor, 0.9);
  assert.equal(
    revised.validation.candidateWape,
    100 / 9,
    'fold fit used .8, not the later .9 revision',
  );
});
test('first day-ahead prospective baseline wins over replay and later forecast revisions', () => {
  const x = fixture();
  const live = x.predictions.map((p) => ({
    ...p,
    baseKwh: p.baseKwh * 0.8,
    source: 'prospective',
  }));
  const revised = live.map((p) => ({
    ...p,
    baseKwh: 999,
    originAt: p.originAt.replace('18:00', '19:00'),
  }));
  const c = calibrateHourly(
    [...x.predictions, ...revised, ...live],
    x.revisions,
    x.now,
  );
  assert.equal(c.source, 'prospective');
  assert.equal(c.factor, 1);
  assert.equal(c.status, 'rejected');
});
test('accepted correction affects only next-day GFS empirical hours and preserves raw baseline and AC cap', () => {
  const config = {
    ...defaultForecastConfig(),
    latitude: 41.068056,
    longitude: 21.036111,
    acKw: 875,
  };
  const readings = Array.from({ length: 20 }, (_, i) =>
    slotsForDay(addDays('2026-09-10', i)).map((s) => ({
      start: s.start,
      production_kwh: clearSkyIrradiance(s.start, config) * 0.6,
      export_kwh: clearSkyIrradiance(s.start, config) * 0.59,
    })),
  ).flat();
  const weather = Array.from({ length: 2 }, (_, i) =>
    slotsForDay(addDays('2026-10-01', i)).map((s) => ({
      ...s,
      irradiance: clearSkyIrradiance(s.start, config),
      temperature: 20,
      cloudCover: 0,
      irradianceKind: 'modeled-ghi',
      resolutionHours: 3,
    })),
  ).flat();
  const input = {
    config,
    readings,
    prices: [],
    weather,
    now: new Date('2026-09-30T08:00:00Z'),
  };
  const base = makeForecast(input),
    corrected = makeForecast({
      ...input,
      hourlyCalibration: { status: 'accepted', factor: 0.8 },
    });
  assert.ok(base.days[0].productionKwh > 0);
  assert.ok(
    Math.abs(
      corrected.days[0].productionKwh - base.days[0].productionKwh * 0.8,
    ) < 1e-8,
  );
  assert.equal(corrected.days[1].productionKwh, base.days[1].productionKwh);
  corrected.days[0].hours.forEach((h, i) => {
    assert.equal(h.baseProductionKwh, base.days[0].hours[i].productionKwh);
    assert.ok(h.productionKwh <= 875);
  });
  const fallback = makeForecast({
    ...input,
    weather: weather.map((w) => ({ ...w, irradianceKind: 'estimated-ghi' })),
    hourlyCalibration: { status: 'accepted', factor: 0.8 },
  });
  assert.equal(fallback.days[0].productionKwh, base.days[0].productionKwh);
});

void test('evening candidate freezes a separate forecast on accepted eligible hours and respects cutoff, receipts and cap', () => {
  const { predictions, revisions, now } = fixture(1.25);
  const day = addDays(now.toISOString().slice(0, 10), 1);
  const hours = slotsForDay(day)
    .slice(10, 14)
    .map((slot) => ({
      start: slot.start,
      productionKwh: 105,
      baseProductionKwh: 100,
      productionSource: 'weather-history',
      weather: { irradianceKind: 'modeled-ghi' },
    }));
  hours[1].weather.irradianceKind = 'estimated-ghi';
  hours[2].productionKwh = null;
  hours[3].baseProductionKwh = null;
  const payload = {
    id: 'official',
    version: 'weather-solar-v3.2',
    issuedAt: now.toISOString(),
    config: { acKw: 120 },
    days: [{ date: day, hours }],
  };
  const original = structuredClone(payload);
  const bases = predictions.map((p) => ({
    ...p,
    source: 'prospective',
    runId: p.originAt,
  }));
  const lateRevisions = revisions.map((r) => ({
    ...r,
    productionKwh: 300,
    observedAt: day + 'T10:00:00Z',
  }));
  const trial = makeEveningCandidate(payload, bases, [
    ...revisions,
    ...lateRevisions,
  ]);
  assert.equal(trial.controlId, 'official');
  assert.equal(trial.baselineRunIds.length, 12);
  assert.equal(trial.calibration.status, 'accepted');
  assert.deepEqual(
    trial.hours.map((h) => h.candidateKwh),
    [120, 105, null, 105],
  );
  assert.deepEqual(payload, original);
  for (const [history, measured, status] of [
    [[], [], 'insufficient'],
    [null, revisions, 'unavailable'],
  ]) {
    const fallback = makeEveningCandidate(payload, history, measured);
    assert.equal(fallback.calibration.status, status);
    assert.ok(fallback.hours.every((h) => h.candidateKwh === h.controlKwh));
  }
  assert.equal(
    makeEveningCandidate(
      { ...payload, issuedAt: '2026-10-03T18:00:00.001Z' },
      bases,
      revisions,
    ),
    null,
  );
  assert.equal(
    makeEveningCandidate(
      { ...payload, version: 'new-control' },
      bases,
      revisions,
    ),
    null,
  );
});

void test('prospective evening score uses the same completed hours, including measured outage zeros', () => {
  const date = '2026-10-25',
    now = new Date('2026-10-25T07:30:00Z');
  const rows = slotsForDay(date).map((s) => ({
    date,
    start: s.start,
    actualKwh: null,
    controlKwh: 10,
    candidateKwh: 8,
    hasCandidate: true,
  }));
  Object.assign(rows[2], { actualKwh: 5 }); // First 02:00
  Object.assign(rows[3], { actualKwh: 0 }); // Repeated 02:00
  Object.assign(rows[4], { actualKwh: 10, candidateKwh: null });
  Object.assign(rows[5], { actualKwh: 12, hasCandidate: false });
  Object.assign(rows[6], { actualKwh: 0, controlKwh: 0, candidateKwh: 0 });
  Object.assign(rows.at(-1), { actualKwh: 1000 });
  assert.deepEqual(scoreEveningOutcomes(rows, now), {
    issuedDays: 1,
    candidateDays: 1,
    officialMeasuredHours: 5,
    pairedHours: 3,
    changedHours: 2,
    actualKwh: 5,
    controlWapePercent: 300,
    candidateWapePercent: 220,
  });
  assert.equal(scoreEveningOutcomes([rows[3]], now).candidateWapePercent, null);
  assert.equal(scoreEveningOutcomes([], now).controlWapePercent, null);
});

void test('parallel hour and cloud forecasts use issued controls and only the revisions known before this issue', () => {
  const issuedAt = '2026-11-20T17:20:00.000Z';
  const slot = slotsForDay('2026-11-21').find((s) => s.hour === 11);
  const target = {
    ...slot,
    productionKwh: 100,
    productionSource: 'weather-history',
    weather: { cloudLow: 50 },
  };
  const forecast = {
    id: 'official',
    version: 'weather-solar-v3.2',
    issuedAt,
    config: { acKw: 120 },
    days: [{ date: '2026-11-21', hours: [target] }],
  };
  const baselines = [],
    revisions = [];
  const add = (day, cloudy, ratio) => {
    const { start, end } = slotsForDay(day).find((s) => s.hour === 11);
    const controlKwh = cloudy ? 100 : 110;
    baselines.push({
      start,
      runId: day,
      controlKwh,
      cloudLow: cloudy ? 50 : 49,
    });
    revisions.push({
      start,
      observedAt: end,
      productionKwh: ratio * controlKwh,
    });
  };
  for (let i = 0; i < 12; ++i)
    add(addDays('2026-11-06', i), i < 6, i < 6 ? 0.2 : 1.8);
  add('2026-11-05', true, 3); // Outside the 14 local day window.
  add('2026-11-20', true, 3); // Origin day, already completed at issue time.
  add('2026-11-18', true, 3);
  revisions.at(-1).observedAt = issuedAt; // Equal to origin is too late.
  add('2026-11-19', true, 3);
  revisions.push({
    ...revisions.at(-1),
    observedAt: '2026-11-19T15:00:00Z',
    productionKwh: null,
  });
  revisions.push({
    ...revisions[0],
    observedAt: '2026-11-21T12:00:00Z',
    productionKwh: 9000,
  });
  const unmodified = structuredClone(forecast);
  const trial = makeParallelCalibration(forecast, baselines, revisions);
  assert.deepEqual(forecast, unmodified);
  assert.equal(trial.status, 'ready');
  assert.equal(trial.controlId, 'official');
  assert.deepEqual(trial.hours[0], {
    start: slot.start,
    controlKwh: 100,
    hourFactor: 1.3,
    cloudFactor: 0.7,
    hourDays: 12,
    cloudDays: 6,
    hourKwh: 120,
    cloudKwh: 70,
  });
  for (const low of [null, 49]) {
    const copy = structuredClone(forecast);
    copy.days[0].hours[0].weather.cloudLow = low;
    const plain = makeParallelCalibration(copy, baselines, revisions).hours[0];
    assert.equal(plain.hourKwh, 120);
    assert.equal(plain.cloudKwh, 120);
  }
  const fewerThanFiveCloudDays = makeParallelCalibration(
    forecast,
    baselines.slice(2),
    revisions,
  ).hours[0];
  assert.equal(fewerThanFiveCloudDays.cloudDays, 4);
  assert.equal(fewerThanFiveCloudDays.cloudKwh, 120);
  for (const [bas, rev] of [
    [null, revisions],
    [baselines, null],
  ]) {
    const unavailable = makeParallelCalibration(forecast, bas, rev);
    assert.equal(unavailable.status, 'unavailable');
    assert.equal(unavailable.hours[0].cloudKwh, 100);
  }
  assert.equal(
    makeParallelCalibration(
      { ...forecast, issuedAt: '2026-11-20T18:00:00.001Z' },
      baselines,
      revisions,
    ),
    null,
  );
  assert.equal(
    makeParallelCalibration(
      { ...forecast, version: 'weather-solar-v4' },
      baselines,
      revisions,
    ),
    null,
  );
});

void test('five samples including the repeated autumn hour represent only four training days', () => {
  const target = slotsForDay('2026-10-27').find((s) => s.hour === 2);
  const forecast = {
    id: 'control',
    version: 'weather-solar-v3.2',
    issuedAt: '2026-10-26T08:00:00Z',
    config: { acKw: 100 },
    days: [
      {
        date: '2026-10-27',
        hours: [
          {
            ...target,
            productionSource: 'weather',
            productionKwh: 10,
            weather: { cloudLow: 0 },
          },
        ],
      },
    ],
  };
  const eligible = [22, 23, 24, 25].flatMap((d) =>
    slotsForDay('2026-10-' + d).filter((s) => s.hour === 2),
  );
  assert.equal(eligible.length, 5);
  const trial = makeParallelCalibration(
    forecast,
    eligible.map((s) => ({
      start: s.start,
      runId: s.start,
      controlKwh: 10,
      cloudLow: 0,
    })),
    eligible.map((s) => ({
      start: s.start,
      observedAt: s.end,
      productionKwh: 0,
    })),
  );
  assert.deepEqual(
    [
      trial.hours[0].hourDays,
      trial.hours[0].cloudDays,
      trial.hours[0].cloudKwh,
    ],
    [4, 4, 10],
  );
});
