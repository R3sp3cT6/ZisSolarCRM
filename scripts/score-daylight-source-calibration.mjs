// Counterfactual power fit for one fixed GHI hypothesis. No production writes.
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { localDate, validDate } from '../lib/energy.ts';
import { addDays } from '../lib/forecast-model.ts';
import { makeParallelCalibration } from '../lib/forecast-parallel-calibration.ts';
import { weatherAdjustedEnergy } from '../lib/forecast-solar.ts';

const [officialPath, ensemblePath, ecmwfPath, lastComplete, output] =
  process.argv.slice(2);
if (!validDate(lastComplete) || !output || process.argv.length !== 7)
  throw Error(
    'Supply a frozen official export with training revisions, archived ensemble, ECMWF, last complete date and output path.',
  );
const read = async (path) => JSON.parse(await readFile(path, 'utf8'));
const [official, ensemble, ecmwf] = await Promise.all(
  [officialPath, ensemblePath, ecmwfPath].map(read),
);
const index = (rows, key) => {
  const m = new Map(rows.map((r) => [r[key], r]));
  assert.equal(m.size, rows.length);
  return m;
};
const ensHours = index(ensemble.rows, 'start'),
  extHours = index(ecmwf.rows, 'start'),
  ensDays = index(ensemble.days, 'date');
const validGhi = (v) => Number.isFinite(v) && v >= 0 && v <= 1800;
const baselines = [],
  scores = [];
const dates = official.days.map((d) => d.date);
assert.equal(new Set(dates).size, dates.length);
assert.deepEqual(
  dates,
  [...dates].sort((a, b) => a.localeCompare(b)),
);
for (const d of official.days) {
  assert.equal(localDate(d.issuedAt), addDays(d.date, -1));
  assert.ok(
    Date.parse(d.issuedAt) <= Date.parse(addDays(d.date, -1) + 'T18:00:00Z'),
  );
  assert.ok(
    Array.isArray(d.trainingRevisions),
    'Re-export per-edition frozen trainingRevisions.',
  );
  const daySources = ensDays.get(d.date);
  assert.equal(Date.parse(daySources.issuedAt), Date.parse(d.issuedAt));
  const providers = ['icon', 'arpege'];
  for (const key of providers) {
    const s = daySources.sources[key];
    if (s)
      assert.ok(
        Date.parse(s.runAt) <= Date.parse(s.fetchedAt) &&
          Date.parse(s.fetchedAt) <= Date.parse(s.issuedAt) &&
          Date.parse(s.issuedAt) <= Date.parse(d.issuedAt),
      );
  }
  const newPower = new Map();
  for (const h of d.hours.filter((h) => h.localHour >= 9 && h.localHour < 15)) {
    const e = ensHours.get(h.start),
      x = extHours.get(h.start);
    if (
      !e ||
      !x ||
      !providers.every((k) => daySources.sources[k] && validGhi(e[k])) ||
      !validGhi(x.ghi) ||
      x.runAt !== addDays(d.date, -1) + 'T06:00:00.000Z' ||
      !(
        Date.parse(x.runAt) <= Date.parse(x.availableAt) &&
        Date.parse(x.availableAt) <= Date.parse(d.issuedAt)
      )
    )
      continue;
    assert.ok(Math.abs(e.officialGhi - h.weather.irradiance) < 1e-7);
    const median = [e.officialGhi, e.icon, e.arpege].sort((a, b) => a - b)[1];
    assert.ok(Math.abs(median - e.ghi) < 1e-7);
    const convert = (g) => {
      const pv = weatherAdjustedEnergy(
        { ...h.weather, irradiance: g },
        d.config,
        d.calibration,
      );
      assert.ok(Number.isFinite(pv) && pv >= 0);
      return Math.min(d.config.acKw, pv * d.gain);
    };
    assert.ok(
      Math.abs(
        Math.min(d.config.acKw, convert(e.officialGhi) * h.cloudFactor) -
          h.cloudKwh,
      ) < 1e-6,
    );
    newPower.set(h.start, convert((median + x.ghi) / 2));
  }
  const simulatedHours = d.hours
    .filter((h) => newPower.has(h.start))
    .map((h) => ({
      start: h.start,
      weather: h.weather,
      productionSource: h.source,
      productionKwh: newPower.get(h.start),
    }));
  const trial = makeParallelCalibration(
    {
      id: d.issuedAt,
      version: 'weather-solar-v3.2',
      config: d.config,
      issuedAt: d.issuedAt,
      days: [{ date: d.date, hours: simulatedHours }],
    },
    baselines.filter((b) => b.configVersion === d.config.version),
    d.trainingRevisions,
  );
  assert.equal(trial?.status, 'ready');
  const factors = index(trial.hours, 'start');
  for (const h of d.hours) {
    if (
      !Number.isFinite(h.actual) ||
      h.actual < 0 ||
      !Number.isFinite(h.cloudKwh) ||
      !['weather-history', 'weather'].includes(h.source)
    )
      continue;
    let fixed = h.cloudKwh,
      fitted = h.cloudKwh;
    let method = 'outside';
    if (h.localHour >= 9 && h.localHour < 15) {
      method = 'unavailable';
      if (newPower.has(h.start)) {
        const f = factors.get(h.start);
        fixed = Math.min(d.config.acKw, newPower.get(h.start) * h.cloudFactor);
        fitted = f.hourDays >= 5 ? f.cloudKwh : fixed;
        method =
          f.hourDays < 5
            ? 'oldFactor'
            : f.cloudDays < 5
              ? 'ownHour'
              : 'ownCloud';
      }
    }
    scores.push({
      date: d.date,
      start: h.start,
      actual: h.actual,
      prior: h.cloudKwh,
      fixed,
      fitted,
      method,
      matchedSatellite: validGhi(h.observedGhi),
    });
  }
  // The fit above only sees earlier alternative forecasts and earlier meter revisions.
  for (const h of simulatedHours)
    baselines.push({
      runId: d.issuedAt,
      configVersion: d.config.version,
      start: h.start,
      controlKwh: h.productionKwh,
      cloudLow: h.weather.cloudLow,
    });
}
function score(rows) {
  const actual = rows.reduce((s, x) => s + x.actual, 0);
  const byModel = Object.fromEntries(
    ['prior', 'fixed', 'fitted'].map((k) => {
      const ae = rows.reduce((s, x) => s + Math.abs(x[k] - x.actual), 0);
      return [k, { ae, wape: actual ? (100 * ae) / actual : null }];
    }),
  );
  return {
    hours: rows.length,
    actual,
    methods: Object.fromEntries(
      ['outside', 'unavailable', 'oldFactor', 'ownHour', 'ownCloud'].map(
        (k) => [k, rows.filter((x) => x.method === k).length],
      ),
    ),
    changedVsFixed: rows.filter((x) => Math.abs(x.fixed - x.fitted) > 1e-7)
      .length,
    ...byModel,
  };
}
const whole = scores.filter((r) => r.date <= lastComplete);
const report = {
  method: 'source-specific-hour-cloud-14d-v1',
  first: official.first,
  lastComplete,
  trainingStarts: official.first,
  whole: score(whole),
  lastSeven: score(whole.filter((r) => r.date >= addDays(lastComplete, -6))),
  window: score(whole.filter((r) => r.method !== 'outside')),
  satelliteMatched: score(whole.filter((r) => r.matchedSatellite)),
  earliestSupportedDate:
    whole.find((r) => r.method === 'ownHour' || r.method === 'ownCloud')
      ?.date ?? null,
  laterPartial: score(scores.filter((r) => r.date > lastComplete)),
  byDay: Object.fromEntries(
    dates.map((date) => [date, score(scores.filter((r) => r.date === date))]),
  ),
};
await writeFile(output, JSON.stringify(report, null, 2) + '\n');
console.log(
  JSON.stringify({
    whole: report.whole,
    lastSeven: report.lastSeven,
    earliestSupportedDate: report.earliestSupportedDate,
  }),
);
