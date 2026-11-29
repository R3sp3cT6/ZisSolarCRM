import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { localDate, slotsForDay, validDate } from '../lib/energy.ts';
import { backtestOrigin } from '../lib/forecast-backtest.ts';
import {
  eveningGfsKwh,
  selectEveningGfs,
} from '../lib/forecast-evening-gfs.ts';
import { addDays } from '../lib/forecast-model.ts';
import { preparePowerAnalogHistory } from '../lib/forecast-power-analog-server.ts';
import {
  powerAnalogFeatures,
  predictPowerAnalog,
} from '../lib/forecast-power-analog.ts';

const [officialPath, gfsPath, historyPath, lastComplete, output] =
  process.argv.slice(2);
assert.ok(
  output && validDate(lastComplete),
  'Supply official export, archived GFS, as-of analog history, final delivery date and output',
);
const read = async (path) => JSON.parse(await readFile(path, 'utf8'));
const [official, sources, archive] = await Promise.all([
  read(officialPath),
  read(gfsPath),
  read(historyPath),
]);
const editions = new Map(archive.editions.map((e) => [e.id, e]));
const history = archive.history.filter(
  (d) =>
    d.version === 'weather-solar-v3.2' &&
    localDate(d.issuedAt) === addDays(d.date, -1) &&
    Date.parse(d.issuedAt) <= Date.parse(d.recordedAt) &&
    Date.parse(d.recordedAt) <= Date.parse(backtestOrigin(d.date).originAt),
);
const days = history.map((d) => ({ ...d, features: powerAnalogFeatures(d) }));
const rows = [];
for (const day of official.days) {
  if (day.date > lastComplete) continue;
  const edition = editions.get(day.controlId),
    original = days.find((d) => d.id === day.controlId);
  assert.ok(
    original &&
      edition &&
      Date.parse(edition.issuedAt) === Date.parse(day.issuedAt),
  );
  assert.equal(original.configVersion, day.config.version);
  const historical = preparePowerAnalogHistory(
    {
      controlId: day.controlId,
      configVersion: day.config.version,
      date: day.date,
      issuedAt: day.issuedAt,
    },
    archive.history,
    [
      {
        ...edition,
        configVersion: edition.configVersion ?? original.configVersion,
      },
    ],
  );
  assert.ok(historical);
  const { past, observations } = historical;
  const gfs = selectEveningGfs(
    sources,
    {
      date: day.date,
      issuedAt: backtestOrigin(day.date).originAt,
      configVersion: day.config.version,
    },
    9,
    16,
  );
  assert.deepEqual(
    day.hours.map((h) => h.start),
    slotsForDay(day.date).map((s) => s.start),
  );
  for (const h of day.hours) {
    if (
      !Number.isFinite(h.actual) ||
      h.actual < 0 ||
      !Number.isFinite(h.cloudKwh) ||
      !['weather', 'weather-history'].includes(h.source)
    )
      continue;
    assert.ok(Date.parse(h.start) + 3600000 <= Date.parse(official.asOf));
    const base = eveningGfsKwh(
      day,
      { ...h, productionSource: h.source, productionKwh: h.official },
      gfs?.hours.get(h.start),
    ).candidateKwh;
    const solarHour = new Date(h.start).getUTCHours(),
      target = original.features.get(solarHour);
    const prediction = predictPowerAnalog(
      base,
      day.config.acKw,
      target,
      past,
      observations,
    );
    const applied = prediction.dates.length > 0;
    rows.push({
      date: day.date,
      hour: h.localHour,
      start: h.start,
      actual: h.actual,
      base,
      analog: prediction.analog,
      analog09To16:
        h.localHour >= 9 && h.localHour < 16 ? prediction.analog : base,
      climate: prediction.climate,
      applied,
      comparableDays: prediction.count,
      historicalDates: prediction.dates,
    });
  }
}
function score(rs) {
  const actual = rs.reduce((s, r) => s + r.actual, 0);
  const metrics = Object.fromEntries(
    ['base', 'analog', 'analog09To16', 'climate'].map((k) => {
      const errorKwh = rs.reduce((s, r) => s + Math.abs(r[k] - r.actual), 0);
      return [
        k,
        { errorKwh, wape: actual > 0 ? (100 * errorKwh) / actual : null },
      ];
    }),
  );
  return {
    hours: rs.length,
    applied: rs.filter((r) => r.applied).length,
    actual,
    ...metrics,
  };
}
const groupBy = (key) =>
  Object.fromEntries(
    [...Map.groupBy(rows, (r) => r[key])].map(([k, rs]) => [k, score(rs)]),
  );
const report = {
  lastComplete,
  asOf: official.asOf,
  all: score(rows),
  development: score(rows.filter((r) => r.date <= '2026-11-20')),
  lastWeek: score(
    rows.filter((r) => r.date >= '2026-11-21' && r.date <= '2026-11-27'),
  ),
  byHour: groupBy('hour'),
  byDate: groupBy('date'),
  rows,
};
await writeFile(output, JSON.stringify(report));
console.log(
  JSON.stringify({
    all: report.all,
    development: report.development,
    lastWeek: report.lastWeek,
  }),
);
