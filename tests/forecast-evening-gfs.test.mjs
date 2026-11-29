import assert from 'node:assert/strict';
import { mock, test } from 'node:test';
import { slotsForDay } from '../lib/energy.ts';
import { backtestOrigin } from '../lib/forecast-backtest.ts';
import {
  selectEveningGfs,
  EVENING_GFS_VERSION,
} from '../lib/forecast-evening-gfs.ts';
import { defaultForecastConfig } from '../lib/forecast-model.ts';
import { weatherAdjustedEnergy } from '../lib/forecast-solar.ts';

const date = '2026-11-29',
  scope = { date, issuedAt: '2026-11-28T17:25:00Z', configVersion: 'site' };
const slots = slotsForDay(date),
  cycle = backtestOrigin(date).weatherRunAt;
const source = {
  id: 'archived-gfs',
  provider: 'gfs',
  configVersion: 'site',
  status: 'ready',
  runAt: cycle,
  fetchedAt: '2026-11-28T17:21:00Z',
  issuedAt: '2026-11-28T17:21:03Z',
  hours: slots.map(({ start }) => ({ start, irradiance: 220 })),
};
void test('evening source requires a complete local window of native 12 UTC intervals available before issue', () => {
  assert.deepEqual(
    [...selectEveningGfs([source], scope).hours.keys()],
    slots.slice(8, 16).map((s) => s.start),
  );
  assert.equal(selectEveningGfs([source], scope, 9, 15).hours.size, 6);
  for (const update of [
    { provider: 'icon' },
    { configVersion: 'other' },
    { runAt: '2026-11-28T06:00:00Z' },
    { issuedAt: '2026-11-28T17:25:01Z' },
    { fetchedAt: '2026-11-28T17:22:00Z' },
    { hours: source.hours.filter((_, i) => i !== 15) },
    { hours: [...source.hours, source.hours[8]] },
  ])
    assert.equal(selectEveningGfs([{ ...source, ...update }], scope), null);
  assert.equal(
    selectEveningGfs([source], { ...scope, issuedAt: '2026-11-28T18:00:01Z' }),
    null,
  );
});

const config = {
  ...defaultForecastConfig(),
  version: 'site',
  acKw: 300,
  latitude: 41.07,
  longitude: 21.04,
};
const calibration = {
  days: 14,
  samples: 112,
  coefficients: [{ hour: 12, factor: 1100 }],
};
const gain = 0.8,
  cloudFactor = 1.1;
const hours = slots.map(({ start, hour }) => {
  const weather = {
    start,
    temperature: 10,
    windSpeed: 2,
    irradiance: hour < 7 ? 0 : 300,
    irradianceKind: 'modeled-ghi',
  };
  const productionKwh =
    weatherAdjustedEnergy(weather, config, calibration) * gain;
  return { start, weather, productionKwh, productionSource: 'weather-history' };
});
const control = {
  id: 'official',
  issuedAt: '2026-11-28T17:20:00Z',
  recordedAt: '2026-11-28T17:20:35Z',
  config,
  calibration,
  hourlyCalibration: { status: 'accepted', factor: gain },
  day: { date, hours },
  parallel: {
    version: 'day-ahead-hour-cloud-v1',
    controlId: 'official',
    date,
    status: 'ready',
    hours: hours.map((h) => ({
      start: h.start,
      controlKwh: h.productionKwh,
      cloudFactor,
      cloudKwh: Math.min(config.acKw, h.productionKwh * cloudFactor),
    })),
  },
};
let sources,
  saved,
  storedControl,
  refreshCount,
  onRefresh,
  readHistory,
  historyCalls;
mock.module('../lib/forecast-power-analog-server.ts', {
  namedExports: {
    readPowerAnalogHistory: async (owner, reference) => {
      historyCalls++;
      assert.equal(owner, 'plant');
      assert.deepEqual(reference, {
        controlId: storedControl.id,
        configVersion: storedControl.config.version,
        date,
        issuedAt: storedControl.issuedAt,
      });
      return readHistory();
    },
  },
});
mock.module('../lib/forecast-daily-factor-sources.ts', {
  namedExports: { readArchivedIrradianceSources: async () => sources },
});
mock.module('../lib/forecast-multimodel-server.ts', {
  namedExports: {
    runModels: async (owner, runAt) => {
      assert.equal(owner, 'plant');
      assert.equal(runAt, cycle);
      refreshCount++;
      onRefresh?.();
    },
  },
});
mock.module('../db/index.ts', {
  namedExports: {
    db: () => ({
      prepare: (sql) => ({
        bind: (...args) => ({
          first: async () => {
            if (sql.includes('INSERT INTO forecast_trials')) {
              assert.match(sql, /clock_timestamp\(\)/);
              assert.match(sql, /ON CONFLICT\(owner,run_key\) DO NOTHING/);
              assert.equal(
                args[5],
                EVENING_GFS_VERSION + ':' + date + ':official',
              );
              saved = {
                payload: {
                  ...JSON.parse(args[7]),
                  issuedAt: new Date().toISOString(),
                  ...(Date.now() >= Date.parse(args[8])
                    ? JSON.parse(args[9])
                    : {}),
                },
              };
              return saved;
            }
            return sql.includes('SELECT payload FROM forecast_trials')
              ? saved
              : storedControl;
          },
        }),
      }),
    }),
  },
});
const { runEveningGfs } = await import('../lib/forecast-evening-gfs-server.ts');
function freeze(t, minute = 25) {
  t.mock.timers.enable({
    apis: ['Date', 'setTimeout'],
    now: Date.parse('2026-11-28T17:' + minute + ':00Z'),
  });
  sources = [source];
  saved = null;
  storedControl = structuredClone(control);
  refreshCount = 0;
  onRefresh = null;
  readHistory = () => ({ past: [], observations: new Map() });
  historyCalls = 0;
}
void test('new evening edition uses both added hours, archived daily/cloud factors, and unchanged controls on a deduplicated retry', async (t) => {
  freeze(t);
  storedControl.day.hours[10].productionSource = 'weather';
  const { status, payload } = await runEveningGfs('plant');
  assert.equal(status, 'issued');
  assert.equal(payload.source.id, source.id);
  for (const [i, h] of payload.hours.entries()) {
    assert.equal(h.controlKwh, control.day.hours[i].productionKwh);
    assert.equal(h.cloudKwh, control.parallel.hours[i].cloudKwh);
    const applied = i >= 8 && i < 16 && i !== 10;
    assert.equal(h.applied, applied);
    const expected = Math.min(
      config.acKw,
      weatherAdjustedEnergy(
        { ...hours[i].weather, irradiance: 220 },
        config,
        calibration,
      ) * gain,
    );
    assert.equal(
      h.candidateKwh,
      applied ? Math.min(config.acKw, expected * cloudFactor) : h.cloudKwh,
    );
  }
  assert.equal((await runEveningGfs('plant')).status, 'existing');
  assert.equal(refreshCount, 0);
});
void test('missing cycle waits first, retries collection, and records explicit final fallback preserving every control', async (t) => {
  freeze(t);
  sources = [];
  assert.equal((await runEveningGfs('plant')).reason, 'source');
  assert.equal(saved, null);
  t.mock.timers.setTime(Date.parse('2026-11-28T17:55:00Z'));
  const { payload } = await runEveningGfs('plant');
  assert.equal(payload.status, 'fallback');
  assert.equal(payload.source, null);
  assert.equal(refreshCount, 2);
  assert.ok(
    payload.hours.every((h) => h.candidateKwh === h.cloudKwh && !h.applied),
  );
});
void test('newly collected GFS can issue before cutoff; missing/mismatched frozen control and out-of-window runs stay unissued', async (t) => {
  freeze(t);
  sources = [];
  onRefresh = () => {
    sources = [source];
  };
  assert.equal((await runEveningGfs('plant')).payload.status, 'ready');
  assert.equal(refreshCount, 1);
  saved = null;
  storedControl.parallel.controlId = 'previous';
  assert.equal((await runEveningGfs('plant')).reason, 'control');
  assert.equal(saved, null);
  for (const time of ['17:24', '18:00', '08:00']) {
    assert.equal(
      (await runEveningGfs('plant', new Date('2026-11-28T' + time + ':00Z')))
        .status,
      'skipped',
    );
  }
});
void test('archives the separately versioned cloud candidate under its own post-refresh source cutoff', async (t) => {
  freeze(t);
  sources = [];
  onRefresh = () => {
    t.mock.timers.setTime(Date.parse('2026-11-28T17:26:00Z'));
    sources = [
      source,
      {
        ...source,
        id: 'icon-ref',
        provider: 'icon',
        issuedAt: '2026-11-28T17:25:35Z',
      },
      {
        ...source,
        id: 'arpege-ref',
        provider: 'arpege',
        issuedAt: '2026-11-28T17:25:36Z',
      },
      {
        ...source,
        id: 'too-late',
        provider: 'icon',
        issuedAt: '2026-11-28T17:26:01Z',
      },
    ];
  };
  const { payload } = await runEveningGfs('plant');
  const candidate = payload.cloudAnalog;
  assert.equal(candidate.version, 'evening-cloud-analog-v1');
  assert.equal(candidate.controlId, storedControl.id);
  assert.equal(candidate.asOf, '2026-11-28T17:26:00.000Z');
  assert.equal(candidate.sources.icon.id, 'icon-ref');
  assert.equal(candidate.sources.arpege.id, 'arpege-ref');
  assert.equal(candidate.sources.gfs.id, payload.source.id);
  assert.equal(candidate.hours[8].candidateKwh, payload.hours[8].cloudKwh);
  assert.equal(historyCalls, 1);
  assert.deepEqual((await runEveningGfs('plant')).payload, payload);
  assert.equal(historyCalls, 1);
});
void test('missing or broken optional history cannot suppress or change the original archive on retry', async (t) => {
  freeze(t);
  const histories = [
    () => null,
    () => {
      throw new Error('storage read failed');
    },
    () => ({
      past: [],
      get observations() {
        throw new Error('invalid optional input');
      },
    }),
  ];
  for (const load of histories) {
    saved = null;
    readHistory = load;
    const { payload, status } = await runEveningGfs('plant');
    assert.equal(status, 'issued');
    assert.equal(payload.status, 'ready');
    assert.ok(!('cloudAnalog' in payload));
    readHistory = () => ({ past: [], observations: new Map() });
    const prior = await runEveningGfs('plant');
    assert.equal(prior.status, 'existing');
    assert.deepEqual(prior.payload, payload);
  }
  // The primary edition may still be issued during the final few seconds.
  saved = null;
  readHistory = () => new Promise(() => {});
  t.mock.timers.setTime(Date.parse('2026-11-28T17:59:59Z'));
  const { payload, status } = await runEveningGfs('plant');
  assert.equal(status, 'issued');
  assert.ok(!('cloudAnalog' in payload));
});
void test('a stalled history read times out without suppressing the original trial', async (t) => {
  freeze(t);
  readHistory = () => new Promise(() => {});
  const running = runEveningGfs('plant');
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(saved, null);
  t.mock.timers.tick(12_000);
  const { status, payload } = await running;
  assert.equal(status, 'issued');
  assert.equal(payload.status, 'ready');
  assert.ok(!('cloudAnalog' in payload));
});
