import assert from 'node:assert/strict';
import { test } from 'node:test';
import { slotsForDay } from '../lib/energy.ts';
import { defaultForecastConfig } from '../lib/forecast-model.ts';
import { weatherAdjustedEnergy } from '../lib/forecast-solar.ts';
import { buildCloudAnalogForecast } from '../lib/forecast-cloud-analog.ts';
import { scoreArchivedGfs } from '../scripts/score-evening-gfs.mjs';

const date = '2026-11-29',
  slots = slotsForDay(date);
const issuedAt = '2026-11-28T17:20:45.000Z',
  recordedAt = '2026-11-28T17:20:52.000Z';
const asOf = '2026-11-28T17:25:00.000Z',
  stamp = '2026-11-28T17:25:10.345567Z';
const config = {
  ...defaultForecastConfig(),
  version: 'plant',
  latitude: 41.07,
  longitude: 21.04,
  acKw: 300,
};
const calibration = {
  days: 14,
  samples: 120,
  coefficients: [{ hour: 12, factor: 1000 }],
};
const reference = (provider, irradiance) => ({
  provider,
  id: provider + '-edition',
  status: 'ready',
  nativeResolutionHours: 1,
  configVersion: config.version,
  runAt: '2026-11-28T12:00:00.000Z',
  fetchedAt: '2026-11-28T17:21:00.000Z',
  issuedAt: '2026-11-28T17:21:01.000Z',
  hours: slots.map(({ start }) => ({ start, irradiance })),
});
const source = reference('gfs', 205),
  icon = reference('icon', 110),
  arpege = reference('arpege', 80);
const hours = slots.map(({ start, hour }) => {
  const weather = {
    start,
    irradiance: hour < 7 ? 0 : 200,
    irradianceKind: 'modeled-ghi',
    temperature: 10,
    windSpeed: 2,
    clearSkyIrradiance: 400,
    cloudLow: 60,
    fogCover: 10,
    radiationRunAt: '2026-11-28T06:00:00Z',
  };
  return {
    start,
    weather,
    productionKwh: weatherAdjustedEnergy(weather, config, calibration),
    productionSource: 'weather-history',
  };
});
const cloud = {
  controlId: 'official',
  date,
  version: 'day-ahead-hour-cloud-v1',
  status: 'ready',
  hours: hours.map((h) => ({
    start: h.start,
    cloudFactor: 1,
    controlKwh: h.productionKwh,
    cloudKwh: h.productionKwh,
  })),
};
const control = {
  id: 'official',
  issuedAt,
  recordedAt,
  config,
  calibration,
  day: { date, hours },
  parallel: cloud,
};
const evidence = {
  sources: [icon, arpege, source],
  weather: [],
  revisions: [
    {
      id: control.id,
      issuedAt,
      configVersion: config.version,
      revisions: [
        {
          start: '2026-11-26T12:00:00.000Z',
          observedAt: '2026-11-26T14:00:00Z',
          productionKwh: 30,
        },
      ],
    },
  ],
};
const forecast = buildCloudAnalogForecast(control, evidence.sources, asOf, {
  past: [],
  observations: new Map(),
});
const trial = {
  controlId: control.id,
  date,
  configVersion: config.version,
  version: 'evening-gfs-hour-cloud-v1',
  status: 'ready',
  issuedAt: stamp,
  controlIssuedAt: issuedAt,
  controlRecordedAt: recordedAt,
  source,
  cloudAnalog: forecast,
  hours: cloud.hours.map((h, i) => ({
    ...h,
    applied: i >= 8 && i < 16,
    gfsGhi: i >= 8 && i < 16 ? 205 : null,
    candidateKwh:
      i >= 8 && i < 16
        ? weatherAdjustedEnergy(
            { ...hours[i].weather, irradiance: 205 },
            config,
            calibration,
          )
        : h.cloudKwh,
  })),
};
const edition = {
  ...control,
  cloud,
  trial,
  version: 'weather-solar-v3.2',
  configVersion: config.version,
  trialIssuedAt: stamp,
  stampMatches: true,
  source,
};
const actuals = new Map([
  [slots[7].start, 0],
  [slots[8].start, 100],
  [slots[9].start, 70],
  [slots[10].start, null],
  [slots[11].start, 200],
]);
const score = (
  row = edition,
  proof = evidence,
  now = new Date(slots[11].start),
) => scoreArchivedGfs([row], actuals, now, proof);

await test('separate verified seven-hour scores share completed, final observations including measured zero', () => {
  const result = score().cloudAnalog;
  assert.deepEqual(result.rejectedDates, []);
  assert.equal(result.issued[0].issuedAt, stamp);
  assert.equal(result.all.pairedHours, 3);
  assert.equal(result.all.appliedHours, 1);
  assert.equal(result.all.actualKwh, 170);
  assert.equal(result.window09To16.pairedHours, 1);
  assert.equal(
    result.window09To16.baselineErrorKwh,
    Math.abs(forecast.hours[9].baselineKwh - 70),
  );
  assert.equal(
    result.window09To16.candidateErrorKwh,
    Math.abs(forecast.hours[9].candidateKwh - 70),
  );
  assert.notEqual(result.window09To16.savedVsBaselineKwh, 0);
  assert.equal(forecast.hours[8].candidateKwh, cloud.hours[8].cloudKwh);
  const beforeDelivery = score(
    edition,
    evidence,
    new Date('2026-11-28T18:01:00Z'),
  ).cloudAnalog;
  assert.equal(beforeDelivery.issued.length, 1);
  assert.equal(beforeDelivery.all.candidateWapePercent, null);
});

await test('old parent records and unavailable optional evidence leave the existing score usable', () => {
  const old = structuredClone(edition);
  delete old.trial.cloudAnalog;
  const legacy = score(old);
  assert.equal(legacy.cloudAnalog.all.pairedHours, 0);
  assert.equal(legacy.cloudAnalog.dueParentDatesWithoutChild, 1);
  assert.deepEqual(legacy.cloudAnalog.rejectedDates, []);
  const unverified = scoreArchivedGfs(
    [edition],
    actuals,
    new Date(slots[11].start),
  );
  assert.deepEqual(unverified.cloudAnalog.unverifiedDates, [date]);
  assert.equal(unverified.cloudAnalog.all.pairedHours, 0);
  assert.deepEqual(legacy.all, unverified.all);
  assert.deepEqual(legacy.all, score().all);
});

await test('reject an altered scope, cutoff, referenced weather, analogue dates or forecast without changing parent totals', () => {
  const changes = [
    (c) => {
      c.version = 'another';
    },
    (c) => {
      c.controlId = 'different';
    },
    (c) => {
      c.date = '2026-11-30';
    },
    (c) => {
      c.asOf = '2026-11-28T17:25:11.000Z';
    },
    (c) => {
      c.asOf = '2026-11-28T17:22:00.000Z';
    },
    (c) => {
      c.sources.icon = null;
    },
    (c) => {
      c.sources.gfs.runAt = '2026-11-28T06:00:00Z';
    },
    (c) => {
      c.sources.arpege.id = 'other';
    },
    (c) => {
      c.hours[9].analogDates = ['2026-11-29'];
    },
    (c) => {
      c.hours[9].irradiance += 30;
    },
    (c) => {
      c.hours[8].applied = true;
    },
    (c) => {
      c.hours[15].baselineKwh += 1;
    },
    (c) => {
      c.hours[9].candidateKwh += 1;
    },
    (c) => {
      c.hours[9] = c.hours[10];
    },
  ];
  for (const change of changes) {
    const row = structuredClone(edition);
    change(row.trial.cloudAnalog);
    const result = score(row);
    assert.deepEqual(result.cloudAnalog.rejectedDates, [date]);
    assert.equal(result.cloudAnalog.all.pairedHours, 0);
    assert.deepEqual(result.all, score().all);
  }
  const shifted = {
    ...icon,
    id: 'later-timely-edition',
    issuedAt: '2026-11-28T17:24:00Z',
  };
  const superseded = score(edition, {
    ...evidence,
    sources: [...evidence.sources, shifted],
  });
  assert.deepEqual(superseded.cloudAnalog.rejectedDates, [date]);
  const badParent = score({ ...edition, stampMatches: false });
  assert.deepEqual(badParent.cloudAnalog.rejectedDates, [date]);
});
