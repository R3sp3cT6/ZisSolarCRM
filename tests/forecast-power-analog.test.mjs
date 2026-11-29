import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  powerAnalogFeatures,
  predictPowerAnalog,
} from '../lib/forecast-power-analog.ts';
import { preparePowerAnalogHistory } from '../lib/forecast-power-analog-server.ts';

function day(date, irradiance, clear, runDate = '2026-10-01') {
  const start = date + 'T08:00:00Z';
  return {
    date,
    issuedAt: '2026-11-20T17:00:00Z',
    hours: [
      {
        start,
        weather: {
          start,
          irradiance,
          clearSkyIrradiance: clear,
          cloudLow: 50,
          fogCover: 0,
          irradianceKind: 'modeled-ghi',
          radiationRunAt: runDate + 'T12:00:00Z',
        },
      },
    ],
  };
}
await test('uses earlier official radiation; low sunlight and unobserved weather have no analog features', () => {
  assert.equal(powerAnalogFeatures(day('2026-11-21', 100, 200)).size, 1);
  assert.equal(powerAnalogFeatures(day('2026-11-21', 100, 10)).size, 0);
  assert.equal(
    powerAnalogFeatures(day('2026-11-21', 100, 200, '2026-11-21')).size,
    0,
  );
});

await test('bulk preparation uses the matched issue, only 30 earlier delivery dates and only previously received completed readings', () => {
  const issuedAt = '2026-11-20T17:21:00Z',
    control = {
      date: '2026-11-21',
      issuedAt,
      controlId: 'target',
      configVersion: 'plant',
    };
  function weather(date, prev) {
    const d = day(date, 100, 200);
    return {
      ...d,
      id: date,
      version: 'weather-solar-v3.2',
      issuedAt: prev + 'T17:20:00Z',
      recordedAt: prev + 'T17:21:00Z',
      configVersion: 'plant',
    };
  }
  const days = [
    weather('2026-10-21', '2026-10-20'),
    weather('2026-10-22', '2026-10-21'),
    weather('2026-11-19', '2026-11-18'),
    weather('2026-11-20', '2026-11-19'),
    weather('2026-11-21', '2026-11-20'),
    {
      ...weather('2026-11-18', '2026-11-17'),
      recordedAt: '2026-11-17T19:00:00Z',
    },
  ];
  const good = {
    start: '2026-11-19T08:00:00Z',
    observedAt: '2026-11-19T09:30:00Z',
    productionKwh: 0,
  };
  const edition = {
    id: 'target',
    issuedAt,
    configVersion: 'plant',
    revisions: [
      good,
      { ...good, start: '2026-11-18T08:00:00Z', observedAt: issuedAt },
      {
        ...good,
        start: '2026-11-20T08:00:00Z',
        observedAt: '2026-11-20T09:30:00Z',
      },
      {
        ...good,
        start: '2026-11-17T08:00:00Z',
        observedAt: '2026-11-17T08:25:00Z',
      },
    ],
  };
  const h = preparePowerAnalogHistory(control, days, [
    { ...edition, id: 'older' },
    edition,
  ]);
  assert.deepEqual(
    h.past.map((d) => d.date),
    ['2026-10-22', '2026-11-19'],
  );
  assert.deepEqual([...h.observations], [[good.start, 0]]);
  assert.equal(
    preparePowerAnalogHistory(
      { ...control, configVersion: 'different' },
      days,
      [edition],
    ),
    null,
  );
  assert.equal(
    preparePowerAnalogHistory(control, [...days, days[1]], [edition]),
    null,
  );
});
await test('five nearest distinct nominated days, actual zero, missing revisions, geometry scaling and fallback', () => {
  const target = powerAnalogFeatures(day('2026-11-21', 100, 200)).get(8);
  const past = Array.from({ length: 7 }, (_, i) => {
    const d = day('2026-11-' + String(i + 10), i === 0 ? 0 : 50, 100);
    return { date: d.date, features: powerAnalogFeatures(d) };
  });
  const observations = new Map(
    past.map((d, i) => [
      d.features.get(8).start,
      [100, 90, 10, 20, 30, 0, null][i],
    ]),
  );
  const answer = predictPowerAnalog(80, 100, target, past, observations);
  assert.equal(answer.count, 6);
  assert.deepEqual(
    answer.dates,
    past
      .slice(1, 6)
      .toReversed()
      .map((d) => d.date),
  );
  assert.equal(answer.analog, 60); // Median of normalized [100,20,40,60,0] is 40.
  observations.delete(past[4].features.get(8).start);
  observations.delete(past[2].features.get(8).start);
  assert.deepEqual(predictPowerAnalog(80, 100, target, past, observations), {
    analog: 80,
    climate: 80,
    count: 4,
    dates: [],
  });
});
