// Compare changes in horizontal irradiance under exactly the same archived kWh conversion.
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { addDays } from '../lib/forecast-model.ts';
import { weatherAdjustedEnergy } from '../lib/forecast-solar.ts';
import { validDate } from '../lib/energy.ts';

const [
  inputPath,
  ensemblePath,
  mosPath,
  externalPath,
  lastComplete,
  output,
  nativePath,
] = process.argv.slice(2);
if (![8, 9].includes(process.argv.length) || !validDate(lastComplete))
  throw Error(
    'Supply frozen editions, ensemble, MOS, independent forecast (or -), last complete date, output path and optional native IFS file.',
  );
const read = async (path) => JSON.parse(await readFile(path, 'utf8'));
const [archive, ensemble, mos, external, native] = await Promise.all([
  read(inputPath),
  read(ensemblePath),
  read(mosPath),
  externalPath === '-' ? null : read(externalPath),
  nativePath ? read(nativePath) : null,
]);
const index = (rows) => {
  const lookup = new Map(rows.map((r) => [r.start, r]));
  assert.equal(lookup.size, rows.length, 'duplicate UTC slot in predictor');
  return lookup;
};
const ens = index(ensemble.rows),
  localMos = index(mos.rows),
  independent = index(external?.rows ?? []);
const nativeByStart = index(native?.rows ?? []);
const sourceDays = new Map(ensemble.days.map((d) => [d.date, d]));
const valid = (v) => Number.isFinite(v) && v >= 0 && v <= 1800;
const methods = [
  'officialGhi',
  'nativeGfs',
  'icon',
  'arpege',
  'median',
  'blockShape',
  'cloudProxy',
  'localMos',
];
if (ensemble.rows.some((r) => 'deadlineGhi' in r))
  methods.push(
    'deadlineMedian',
    'deadlineIcon',
    'deadlineGfs',
    'deadlineArpege',
  );
if (external) methods.push('ecmwf', 'ecmwfAndMedian');
if (native) methods.push('nativeIfsNominal');
if (ensemble.rows.some((r) => 'denseGhi' in r))
  methods.push('denseArchivedEarlier', 'denseRealReceipt');
const observedKey = 'observedAfterDelivery';
const measured = [];
for (const day of archive.days) {
  const sourceDay = sourceDays.get(day.date);
  assert.equal(Date.parse(sourceDay.issuedAt), Date.parse(day.issuedAt));
  const cutoff = Date.parse(addDays(day.date, -1) + 'T18:00:00Z');
  for (const [sources, limit] of [
    [sourceDay.sources, Date.parse(day.issuedAt)],
    [sourceDay.deadlineSources, cutoff],
  ]) {
    for (const s of Object.values(sources ?? {})) {
      if (s)
        assert.ok(
          Date.parse(s.runAt) <= Date.parse(s.fetchedAt) &&
            Date.parse(s.fetchedAt) <= Date.parse(s.issuedAt) &&
            Date.parse(s.issuedAt) <= limit,
        );
    }
  }
  for (const h of day.hours) {
    if (
      !Number.isFinite(h.cloudKwh) ||
      !Number.isFinite(h.actual) ||
      h.actual < 0 ||
      !['weather', 'weather-history'].includes(h.source)
    )
      continue;
    const window = h.localHour >= 9 && h.localHour < 15;
    const entry = {
      date: day.date,
      start: h.start,
      localHour: h.localHour,
      actual: h.actual,
      window,
      observedGhi: h.observedGhi,
      officialGhi: h.weather?.irradiance,
      predictions: {},
    };
    measured.push(entry);
    if (!window) {
      for (const name of [...methods, observedKey])
        entry.predictions[name] = { power: h.cloudKwh };
      continue;
    }
    const g = h.weather.irradiance,
      e = ens.get(h.start),
      m = localMos.get(h.start),
      x = independent.get(h.start);
    assert.ok(
      h.source === 'weather-history' &&
        h.weather.irradianceKind === 'modeled-ghi' &&
        valid(g),
    );
    assert.ok(
      e &&
        Math.abs(e.officialGhi - g) < 1e-7 &&
        m &&
        Math.abs(m.baselineGhi - g) < 1e-7,
      'Weather inputs do not match official edition at ' + h.start,
    );
    assert.equal(Date.parse(m.issuedAt), Date.parse(day.issuedAt));
    const available =
      x &&
      x.runAt === addDays(day.date, -1) + 'T06:00:00.000Z' &&
      Date.parse(x.runAt) <= Date.parse(x.availableAt) &&
      Date.parse(x.availableAt) <= Date.parse(day.issuedAt);
    const newSource = available && valid(x.ghi) ? x.ghi : null;
    const nativeHour = nativeByStart.get(h.start);
    const nativeEligible =
      nativeHour &&
      nativeHour.runAt === addDays(day.date, -1) + 'T06:00:00.000Z' &&
      Date.parse(nativeHour.runAt) + 8 * 3600000 <= Date.parse(day.issuedAt);
    const sourcesPresent = valid(e.icon) && valid(e.arpege);
    const raw = {
      officialGhi: g,
      nativeGfs: e.gfs,
      icon: e.icon,
      arpege: e.arpege,
      median: sourcesPresent ? e.ghi : null,
      blockShape: sourcesPresent ? e.shapeGhi : null,
      cloudProxy: e.metGhi,
      localMos: m.applied ? m.ghi : null,
      deadlineMedian:
        valid(e.deadlineIcon) && valid(e.deadlineArpege) ? e.deadlineGhi : null,
      deadlineIcon: e.deadlineIcon,
      deadlineGfs: e.deadlineGfs,
      deadlineArpege: e.deadlineArpege,
      ecmwf: newSource,
      ecmwfAndMedian:
        valid(newSource) && sourcesPresent ? (newSource + e.ghi) / 2 : null,
      nativeIfsNominal: nativeEligible ? nativeHour.ghi : null,
      denseArchivedEarlier: e.denseGhi,
      denseRealReceipt: e.denseReceiptGhi,
      [observedKey]: h.observedGhi,
    };
    function asPower(ghi) {
      const base = weatherAdjustedEnergy(
        { ...h.weather, irradiance: ghi },
        day.config,
        day.calibration,
      );
      assert.ok(Number.isFinite(base));
      const control = Math.min(day.config.acKw, base * day.gain);
      return Math.min(day.config.acKw, control * h.cloudFactor);
    }
    assert.ok(
      Math.abs(asPower(g) - h.cloudKwh) < 1e-6,
      'Baseline mismatch: ' + h.start,
    );
    for (const name of [...methods, observedKey]) {
      const v = raw[name],
        ghi = valid(v) ? v : g;
      entry.predictions[name] = {
        ghi,
        power: ghi === g ? h.cloudKwh : asPower(ghi),
        hasValue: valid(v),
      };
    }
  }
}
function score(rows, name) {
  let a = 0,
    wA = 0,
    ae = 0,
    wAe = 0,
    pairs = 0,
    n = 0,
    radAbs = 0,
    radSigned = 0,
    radSquared = 0,
    radTotal = 0,
    changed = 0,
    provided = 0;
  for (const r of rows) {
    const p = r.predictions[name],
      err = Math.abs(p.power - r.actual);
    ae += err;
    a += r.actual;
    if (!r.window) continue;
    pairs++;
    wAe += err;
    wA += r.actual;
    if (p.hasValue) provided++;
    if (Math.abs(p.ghi - r.officialGhi) > 1e-7) changed++;
    if (!valid(r.observedGhi)) continue;
    const d = p.ghi - r.observedGhi;
    n++;
    radTotal += r.observedGhi;
    radAbs += Math.abs(d);
    radSigned += d;
    radSquared += d * d;
  }
  return {
    hours: rows.length,
    actualKwh: a,
    powerAbsoluteErrorKwh: ae,
    powerWape: a ? (100 * ae) / a : null,
    windowHours: pairs,
    windowActualKwh: wA,
    windowAbsoluteErrorKwh: wAe,
    windowWape: wA ? (100 * wAe) / wA : null,
    providedWindowHours: provided,
    changedWindowHours: changed,
    strictSolarHours: n,
    ghiMae: n ? radAbs / n : null,
    ghiBias: n ? radSigned / n : null,
    ghiRmse: n ? Math.sqrt(radSquared / n) : null,
    ghiWape: radTotal ? (100 * radAbs) / radTotal : null,
  };
}
const whole = measured.filter((r) => r.date <= lastComplete);
assert.ok(whole.some((r) => r.date === lastComplete));
const checkFrom = addDays(lastComplete, -6);
const periods = {
  whole,
  initial: whole.filter((r) => r.date < checkFrom),
  lastSeven: whole.filter((r) => r.date >= checkFrom),
  laterPartial: measured.filter((r) => r.date > lastComplete),
  matchedSatellite: whole.filter((r) => r.window && valid(r.observedGhi)),
  missingSatellite: whole.filter((r) => r.window && !valid(r.observedGhi)),
};
const byPeriod = Object.fromEntries(
  Object.entries(periods).map(([k, rows]) => [
    k,
    Object.fromEntries(
      [...methods, observedKey].map((name) => [name, score(rows, name)]),
    ),
  ]),
);
const outside = score(
  whole.filter((r) => !r.window),
  'officialGhi',
);
const availableAtOriginalIssue = methods.filter(
  (s) =>
    !s.startsWith('deadline') &&
    s !== 'nativeIfsNominal' &&
    s !== 'denseArchivedEarlier',
);
const selectedByEarlyGhi = availableAtOriginalIssue.reduce(
  (best, s) =>
    byPeriod.initial[s].ghiMae < byPeriod.initial[best].ghiMae ? s : best,
  'officialGhi',
);
const dates = [...new Set(whole.map((r) => r.date))];
const byDate = Object.fromEntries(
  dates.map((d) => [
    d,
    Object.fromEntries(
      methods.map((name) => {
        const v = score(
          whole.filter((r) => r.date === d),
          name,
        );
        return [
          name,
          {
            powerErrorKwh: v.powerAbsoluteErrorKwh,
            ghiMae: v.ghiMae,
            strictSolarHours: v.strictSolarHours,
          },
        ];
      }),
    ),
  ]),
);
const byHour = Object.fromEntries(
  [9, 10, 11, 12, 13, 14].map((h) => [
    h,
    Object.fromEntries(
      methods.map((name) => [
        name,
        score(
          whole.filter((r) => r.localHour === h),
          name,
        ),
      ]),
    ),
  ]),
);
const result = {
  first: archive.first,
  lastComplete,
  checkFrom,
  asOf: archive.asOf,
  selectedByEarlyGhi,
  byPeriod,
  outsideAbsoluteErrorKwh: outside.powerAbsoluteErrorKwh,
  outsideOnlyWape:
    (100 * outside.powerAbsoluteErrorKwh) /
    byPeriod.whole.officialGhi.actualKwh,
  byDate,
  byHour,
};
await writeFile(output, JSON.stringify(result, null, 2) + '\n');
console.table(
  Object.fromEntries(
    Object.entries(byPeriod.whole).map(([k, s]) => [
      k,
      {
        'GHI MAE': s.ghiMae?.toFixed(2),
        'WAPE (%)': s.powerWape?.toFixed(2),
        '09–15 WAPE': s.windowWape?.toFixed(2),
        'first GHI MAE': byPeriod.initial[k].ghiMae?.toFixed(2),
        'last GHI MAE': byPeriod.lastSeven[k].ghiMae?.toFixed(2),
        'last WAPE': byPeriod.lastSeven[k].powerWape?.toFixed(2),
      },
    ]),
  ),
);
console.log(
  JSON.stringify({
    selectedByEarlyGhi,
    outsideOnlyWape: result.outsideOnlyWape,
    actualHours: whole.length,
    laterPartial: byPeriod.laterPartial.officialGhi.hours,
  }),
);
