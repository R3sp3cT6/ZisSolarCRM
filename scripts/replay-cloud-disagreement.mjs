// Select the weather-only challenger on the development dates, then score untouched dates.
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { db } from '../db/index.ts';
import { localDate, slotsForDay, validDate } from '../lib/energy.ts';
import { addDays } from '../lib/forecast-model.ts';
import { backtestOrigin } from '../lib/forecast-backtest.ts';
import { dayAheadIssueBounds } from '../lib/forecast-day-ahead-sql.ts';
import { readArchivedIrradianceSources } from '../lib/forecast-daily-factor-sources.ts';
import { selectDaylightIrradianceSources } from '../lib/forecast-daylight-sources.ts';
import {
  eveningGfsKwh,
  selectEveningGfs,
} from '../lib/forecast-evening-gfs.ts';
import { cloudDisagreementGhi } from '../lib/forecast-cloud-disagreement.ts';

const [input, developmentEnd, lastComplete, output] = process.argv.slice(2);
if (
  process.argv.length !== 6 ||
  !validDate(developmentEnd) ||
  !validDate(lastComplete)
)
  throw Error(
    'Supply the frozen official export, last development date, last complete date and output path.',
  );
const archive = JSON.parse(await readFile(input, 'utf8'));
assert.ok(
  archive.first <= developmentEnd &&
    developmentEnd < lastComplete &&
    lastComplete <= archive.last &&
    lastComplete < localDate(archive.asOf),
);
const { results: plants } = await db()
  .prepare("SELECT owner FROM plants WHERE name='ZIS Solar' LIMIT 2")
  .all();
assert.equal(plants.length, 1);
const sources = await readArchivedIrradianceSources(
  plants[0].owner,
  ...dayAheadIssueBounds(archive.first, addDays(archive.last, 1)),
);
const methods = ['gfs', 'median', 'lowerQuartileWhenDisagree', 'timing'];
const rows = [],
  editions = [];
const proof = (source) =>
  source && {
    id: source.id,
    runAt: source.runAt,
    issuedAt: source.issuedAt,
    fetchedAt: source.fetchedAt,
  };
for (const day of archive.days) {
  const deadline = backtestOrigin(day.date).originAt;
  assert.ok(
    localDate(day.issuedAt) === addDays(day.date, -1) &&
      Date.parse(day.issuedAt) <= Date.parse(day.recordedAt) &&
      Date.parse(day.recordedAt) <= Date.parse(deadline) &&
      Date.parse(deadline) <= Date.parse(archive.asOf),
  );
  const scope = {
    date: day.date,
    issuedAt: deadline,
    configVersion: day.config.version,
  };
  const { icon, arpege } = selectDaylightIrradianceSources(
    sources,
    scope,
    9,
    16,
  );
  const gfs = selectEveningGfs(sources, scope, 9, 16);
  const neighbors = selectEveningGfs(sources, scope, 8, 17);
  editions.push({
    date: day.date,
    deadline,
    controlId: day.controlId,
    gfs: proof(gfs),
    icon: proof(icon),
    arpege: proof(arpege),
    neighbors: proof(neighbors),
  });
  const slots = slotsForDay(day.date);
  assert.deepEqual(
    day.hours.map((h) => h.start),
    slots.map((s) => s.start),
  );
  for (const [i, h] of day.hours.entries()) {
    if (
      !Number.isFinite(h.actual) ||
      h.actual < 0 ||
      !Number.isFinite(h.cloudKwh) ||
      !['weather', 'weather-history'].includes(h.source)
    )
      continue;
    assert.ok(Date.parse(h.start) + 3600000 <= Date.parse(archive.asOf));
    const hour = {
      ...h,
      productionKwh: h.official,
      productionSource: h.source,
    };
    const raw = gfs?.hours.get(h.start),
      clear = h.weather?.clearSkyIrradiance;
    const iconGhi = icon?.hours.get(h.start),
      arpegeGhi = arpege?.hours.get(h.start);
    const ghi = {
      gfs: raw,
      median: raw,
      timing: raw,
      lowerQuartileWhenDisagree: cloudDisagreementGhi(
        raw,
        iconGhi,
        arpegeGhi,
        clear,
      ),
    };
    if (raw !== undefined) {
      if (iconGhi !== undefined && arpegeGhi !== undefined)
        ghi.median = [raw, iconGhi, arpegeGhi].sort((a, b) => a - b)[1];
      if (clear > 0 && neighbors?.id === gfs.id) {
        const indices = [day.hours[i - 1], day.hours[i + 1]].map((n) =>
          n?.weather?.clearSkyIrradiance > 0
            ? neighbors.hours.get(n.start) / n.weather.clearSkyIrradiance
            : null,
        );
        if (indices.every(Number.isFinite))
          ghi.timing = Math.max(
            0,
            Math.min(
              1800,
              0.5 * raw + 0.25 * clear * (indices[0] + indices[1]),
            ),
          );
      }
    }
    const predictions = Object.fromEntries(
      methods.map((k) => [k, eveningGfsKwh(day, hour, ghi[k]).candidateKwh]),
    );
    assert.ok(Object.values(predictions).every(Number.isFinite));
    if (slots[i].hour < 9 || slots[i].hour >= 16)
      for (const k of methods) assert.equal(predictions[k], h.cloudKwh);
    rows.push({
      date: day.date,
      start: h.start,
      hour: slots[i].hour,
      actual: h.actual,
      ...predictions,
    });
  }
}
assert.equal(
  new Set(rows.map((h) => h.start)).size,
  rows.length,
  'Duplicate measured slot',
);
function score(selected, key) {
  const actualKwh = selected.reduce((s, r) => s + r.actual, 0);
  const errorKwh = selected.reduce(
    (s, r) => s + Math.abs(r.actual - r[key]),
    0,
  );
  const changed = selected.filter(
    (r) => Math.abs(r[key] - r.gfs) > 1e-7,
  ).length;
  return {
    hours: selected.length,
    actualKwh,
    errorKwh,
    wape: actualKwh > 0 ? (100 * errorKwh) / actualKwh : null,
    changed,
  };
}
const development = rows.filter((r) => r.date <= developmentEnd);
const complete = rows.filter((r) => r.date <= lastComplete);
const validation = complete.filter((r) => r.date > developmentEnd);
assert.ok(development.length > 0 && validation.length > 0);
const developmentScores = Object.fromEntries(
  methods.map((k) => [k, score(development, k)]),
);
const winner = methods.reduce((best, k) =>
  developmentScores[best].errorKwh <= developmentScores[k].errorKwh ? best : k,
);
const comparison = (selection) => ({
  gfs: score(selection, 'gfs'),
  candidate: score(selection, winner),
});
const report = {
  mode: 'day-ahead-weather-development-selection',
  asOf: archive.asOf,
  developmentEnd,
  lastComplete,
  winner,
  developmentScores,
  development: comparison(development),
  validation: comparison(validation),
  whole: comparison(complete),
  laterPartial: comparison(rows.filter((r) => r.date > lastComplete)),
  byDate: Object.fromEntries(
    [...Map.groupBy(complete, (r) => r.date)].map(([d, rs]) => [
      d,
      comparison(rs),
    ]),
  ),
  byHour: Object.fromEntries(
    [...Map.groupBy(complete, (r) => r.hour)].map(([h, rs]) => [
      h,
      comparison(rs),
    ]),
  ),
  editions,
  rows: rows.map((r) => ({
    start: r.start,
    date: r.date,
    hour: r.hour,
    actual: r.actual,
    gfs: r.gfs,
    candidate: r[winner],
  })),
};
await writeFile(output, JSON.stringify(report, null, 2) + '\n');
console.log(
  JSON.stringify(
    {
      winner,
      whole: report.whole,
      validation: report.validation,
      developmentScores,
    },
    null,
    2,
  ),
);
