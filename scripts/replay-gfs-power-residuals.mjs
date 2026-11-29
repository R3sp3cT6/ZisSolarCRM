// Compare two fixed power corrections using archived inputs and as-issued meter revisions.
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { localDate } from '../lib/energy.ts';
import { backtestOrigin } from '../lib/forecast-backtest.ts';
import {
  eveningGfsKwh,
  selectEveningGfs,
} from '../lib/forecast-evening-gfs.ts';
import {
  localMos,
  mosFeatures,
  mosTraining,
} from '../lib/forecast-local-mos.ts';
import { weatherAdjustedEnergy } from '../lib/forecast-solar.ts';

const [input, archive, lastTraining, lastScored, output] =
  process.argv.slice(2);
if (!output || lastTraining >= lastScored)
  throw Error(
    'Expected official export, native GFS archive, last selection date, last complete date, result path.',
  );
const read = async (p) => JSON.parse(await readFile(p, 'utf8'));
const [official, editions] = await Promise.all([read(input), read(archive)]);
const methods = ['control', 'localMos', 'pooled'];
const history = [],
  rows = [];
let firstHoldoutTraining;

// Estimate the typical signed power error in units of the same hour's modeled clear-sky
// production. Gradual weather/hour weights keep nearby situations in the fit. Give each
// example weight proportional to its clear-sky output (our loss is absolute kWh).
function pooledPrediction(examples, target, capacity) {
  if (!(target.clearPower > 0) || !Number.isFinite(target.lowCloud))
    return target.baseKwh;
  const pairs = examples
    .filter((h) => h.clearPower > 0 && Number.isFinite(h.lowCloud))
    .map((h) => {
      const distance =
        ((h.solarHour - target.solarHour) / 2) ** 2 +
        ((h.csi - target.csi) / 0.3) ** 2 +
        ((h.lowCloud - target.lowCloud) / 0.3) ** 2;
      return {
        day: localDate(h.start),
        residual: (h.actualKwh - h.baseKwh) / h.clearPower,
        weight: h.clearPower * Math.exp(-distance / 2),
      };
    });
  const weights = new Map();
  for (const p of pairs)
    weights.set(p.day, (weights.get(p.day) ?? 0) + p.weight);
  const total = pairs.reduce((s, p) => s + p.weight, 0);
  const effectiveDays =
    total ** 2 / [...weights.values()].reduce((s, w) => s + w * w, 0);
  if (!(effectiveDays >= 5)) return target.baseKwh;
  const sorted = pairs.sort((a, b) => a.residual - b.residual);
  let cumulative = 0;
  const median = sorted.find(
    (p) => (cumulative += p.weight) >= total / 2,
  ).residual;
  const correction =
    target.clearPower * Math.min(0.25, Math.max(-0.25, median / 2));
  return Math.min(capacity, Math.max(0, target.baseKwh + correction));
}

for (const day of official.days.filter((d) => d.date <= lastScored)) {
  const cutoff = backtestOrigin(day.date).originAt;
  assert.ok(day.issuedAt <= day.recordedAt && day.recordedAt <= cutoff);
  const gfs = selectEveningGfs(
    editions,
    { date: day.date, issuedAt: cutoff, configVersion: day.config.version },
    9,
    16,
  );
  const origin = new Date(cutoff);
  const revisions = day.trainingRevisions.map((r, i) => ({
    ...r,
    id: String(i).padStart(8, '0'),
  }));
  const train = mosTraining(
    history.filter((h) => h.configVersion === day.config.version),
    revisions,
    origin,
    day.config.acKw,
  );
  if (day.date > lastTraining && !firstHoldoutTraining)
    firstHoldoutTraining = train;
  const pending = [];
  for (const h of day.hours) {
    const ghi = gfs?.hours.get(h.start);
    const base = eveningGfsKwh(
      day,
      { ...h, productionKwh: h.official, productionSource: h.source },
      ghi,
    );
    const preds = {
      control: base.candidateKwh,
      localMos: base.candidateKwh,
      pooled: base.candidateKwh,
    };
    const frozen = { ...preds };
    if (base.applied) {
      const features = mosFeatures(h.start, ghi, day.config);
      const target = {
        ...features,
        configVersion: day.config.version,
        start: h.start,
        originAt: cutoff,
        lowCloud: Number.isFinite(h.weather.cloudLow)
          ? h.weather.cloudLow / 100
          : null,
        clearPower: weatherAdjustedEnergy(
          { ...h.weather, irradiance: features.clearSky },
          day.config,
          day.calibration,
        ),
        baseKwh: base.candidateKwh,
      };
      function apply(train, p) {
        p.localMos = localMos(
          train,
          target,
          origin,
          day.config.acKw,
        ).productionKwh;
        p.pooled = pooledPrediction(train, target, day.config.acKw);
      }
      apply(train, preds);
      if (firstHoldoutTraining) apply(firstHoldoutTraining, frozen);
      pending.push(target);
    }
    if (
      Number.isFinite(h.actual) &&
      h.actual >= 0 &&
      Number.isFinite(base.candidateKwh) &&
      ['weather-history', 'weather'].includes(h.source)
    ) {
      rows.push({
        date: day.date,
        start: h.start,
        hour: h.localHour,
        actual: h.actual,
        preds,
        frozen: firstHoldoutTraining ? frozen : preds,
      });
    }
  }
  history.push(...pending);
}
function score(data, field = 'preds') {
  const actual = data.reduce((s, r) => s + r.actual, 0);
  const errors = Object.fromEntries(
    methods.map((key) => {
      const error = data.reduce(
        (s, r) => s + Math.abs(r[field][key] - r.actual),
        0,
      );
      const changed = data.filter(
        (r) => Math.abs(r[field][key] - r.preds.control) > 1e-8,
      ).length;
      return [
        key,
        { error, changed, wape: actual > 0 ? (100 * error) / actual : null },
      ];
    }),
  );
  return { hours: data.length, actual, ...errors };
}
const fit = rows.filter((r) => r.date <= lastTraining),
  hold = rows.filter((r) => r.date > lastTraining);
assert.ok(fit.length && hold.length);
const development = score(fit);
const selected = methods.reduce((a, b) =>
  development[a].error <= development[b].error ? a : b,
);
const summary = {
  selected,
  development,
  holdout: score(hold),
  fixedHoldout: score(hold, 'frozen'),
  all: score(rows),
};
await writeFile(output, JSON.stringify({ ...summary, rows }, null, 2));
console.log(JSON.stringify(summary, null, 2));
