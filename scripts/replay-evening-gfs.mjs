// Read-only replay against final meter readings and sources received by the previous day's cutoff.
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { db } from '../db/index.ts';
import { localDate, slotsForDay, validDate } from '../lib/energy.ts';
import { backtestOrigin } from '../lib/forecast-backtest.ts';
import { dayAheadIssueBounds } from '../lib/forecast-day-ahead-sql.ts';
import { readArchivedIrradianceSources } from '../lib/forecast-daily-factor-sources.ts';
import {
  eveningGfsKwh,
  selectEveningGfs,
} from '../lib/forecast-evening-gfs.ts';
import { addDays } from '../lib/forecast-model.ts';

const [input, lastComplete, output] = process.argv.slice(2);
if (process.argv.length !== 5 || !validDate(lastComplete))
  throw Error(
    'Supply the frozen official export, last complete date and output path.',
  );
const archive = JSON.parse(await readFile(input, 'utf8'));
assert.ok(validDate(archive.first) && validDate(archive.last));
assert.ok(archive.first <= lastComplete && lastComplete <= archive.last);
assert.ok(
  lastComplete < localDate(archive.asOf),
  'Last complete date must precede the extraction day.',
);
const { results: plants } = await db()
  .prepare("SELECT owner FROM plants WHERE name='ZIS Solar' LIMIT 2")
  .all();
assert.equal(plants.length, 1);
const sources = await readArchivedIrradianceSources(
  plants[0].owner,
  ...dayAheadIssueBounds(archive.first, addDays(archive.last, 1)),
);

const rows = [],
  editions = [],
  peakSatellitePairs = [];
const datesSeen = new Set();
for (const day of archive.days) {
  assert.ok(
    !datesSeen.has(day.date) &&
      archive.first <= day.date &&
      day.date <= archive.last,
  );
  datesSeen.add(day.date);
  const deadline = backtestOrigin(day.date).originAt;
  const recorded = Date.parse(day.recordedAt);
  assert.ok(day.controlId && localDate(day.issuedAt) === addDays(day.date, -1));
  assert.ok(
    Date.parse(day.issuedAt) <= recorded && recorded <= Date.parse(deadline),
  );
  assert.ok(Date.parse(deadline) <= Date.parse(archive.asOf));
  const scope = {
    date: day.date,
    issuedAt: deadline,
    configVersion: day.config.version,
  };
  const six = selectEveningGfs(sources, scope, 9, 15);
  const seven = selectEveningGfs(sources, scope, 9, 16);
  const eight = selectEveningGfs(sources, scope, 8, 16);
  const provenance = (s) =>
    s && {
      id: s.id,
      runAt: s.runAt,
      fetchedAt: s.fetchedAt,
      issuedAt: s.issuedAt,
    };
  editions.push({
    date: day.date,
    controlId: day.controlId,
    controlRecordedAt: day.recordedAt,
    deadline,
    six: provenance(six),
    seven: provenance(seven),
    eight: provenance(eight),
  });
  assert.deepEqual(
    day.hours.map((h) => h.start),
    slotsForDay(day.date).map((h) => h.start),
  );
  for (const h of day.hours) {
    if (
      !Number.isFinite(h.actual) ||
      h.actual < 0 ||
      !Number.isFinite(h.cloudKwh) ||
      !['weather', 'weather-history'].includes(h.source)
    )
      continue;
    assert.ok(
      Number.isFinite(h.official) &&
        Date.parse(h.start) + 3600000 <= Date.parse(archive.asOf),
    );
    const frozen = {
      ...h,
      productionKwh: h.official,
      productionSource: h.source,
    };
    const narrow = eveningGfsKwh(day, frozen, six?.hours.get(h.start));
    const afternoon = eveningGfsKwh(day, frozen, seven?.hours.get(h.start));
    const expanded = eveningGfsKwh(day, frozen, eight?.hours.get(h.start));
    assert.ok(
      Number.isFinite(narrow.candidateKwh) &&
        Number.isFinite(afternoon.candidateKwh) &&
        Number.isFinite(expanded.candidateKwh),
    );
    if (h.localHour < 9 || h.localHour >= 16) {
      assert.equal(afternoon.applied, false);
      assert.equal(afternoon.candidateKwh, h.cloudKwh);
    }
    // After-delivery attribution for the four largest November error hours.
    // Keep observed irradiance out of every day-ahead prediction.
    if (
      day.date <= lastComplete &&
      h.localHour >= 9 &&
      h.localHour < 13 &&
      afternoon.applied &&
      Number.isFinite(h.observedGhi)
    ) {
      const observed = eveningGfsKwh(day, frozen, h.observedGhi);
      if (observed.applied) {
        peakSatellitePairs.push({
          actual: h.actual,
          gfs: afternoon.candidateKwh,
          satellite: observed.candidateKwh,
        });
      }
    }
    rows.push({
      date: day.date,
      hour: h.localHour,
      actual: h.actual,
      official: h.official,
      cloud: h.cloudKwh,
      six: narrow.candidateKwh,
      seven: afternoon.candidateKwh,
      eight: expanded.candidateKwh,
      appliedSix: narrow.applied,
      appliedSeven: afternoon.applied,
      appliedEight: expanded.applied,
    });
  }
}

function summarize(selected) {
  const sum = (value) => selected.reduce((s, h) => s + value(h), 0);
  const actualKwh = sum((h) => h.actual);
  const scores = Object.fromEntries(
    ['official', 'cloud', 'six', 'seven', 'eight'].map((key) => {
      const overKwh = sum((h) => Math.max(h[key] - h.actual, 0));
      const underKwh = sum((h) => Math.max(h.actual - h[key], 0));
      const errorKwh = overKwh + underKwh;
      return [
        key,
        {
          errorKwh,
          overKwh,
          underKwh,
          wape: actualKwh > 0 ? (100 * errorKwh) / actualKwh : null,
        },
      ];
    }),
  );
  return {
    hours: selected.length,
    actualKwh,
    appliedSix: sum((h) => Number(h.appliedSix)),
    appliedSeven: sum((h) => Number(h.appliedSeven)),
    appliedEight: sum((h) => Number(h.appliedEight)),
    ...scores,
  };
}
const complete = rows.filter((r) => r.date <= lastComplete);
assert.ok(complete.some((r) => r.date === lastComplete));
const whole = summarize(complete);
const group = (key) =>
  Object.fromEntries(
    [...Map.groupBy(complete, (r) => r[key])].map(([k, rs]) => [
      k,
      summarize(rs),
    ]),
  );
const lastSevenFrom = addDays(lastComplete, -6);
const peakSatelliteActual = peakSatellitePairs.reduce(
  (sum, h) => sum + h.actual,
  0,
);
const result = {
  mode: 'retrospective-as-of-replay',
  first: archive.first,
  lastComplete,
  asOf: archive.asOf,
  whole,
  lastSevenFrom,
  lastSeven: summarize(complete.filter((r) => r.date >= lastSevenFrom)),
  laterPartial: summarize(rows.filter((r) => r.date > lastComplete)),
  outside: summarize(complete.filter((r) => r.hour < 8 || r.hour >= 16)),
  outside09To16: summarize(complete.filter((r) => r.hour < 9 || r.hour >= 16)),
  afterDelivery09To13: {
    hours: peakSatellitePairs.length,
    actualKwh: peakSatelliteActual,
    gfsErrorKwh: peakSatellitePairs.reduce(
      (sum, h) => sum + Math.abs(h.gfs - h.actual),
      0,
    ),
    satelliteErrorKwh: peakSatellitePairs.reduce(
      (sum, h) => sum + Math.abs(h.satellite - h.actual),
      0,
    ),
  },
  byDate: group('date'),
  byHour: group('hour'),
  editions,
};
await writeFile(output, JSON.stringify(result, null, 2) + '\n');
console.log(
  JSON.stringify(
    {
      first: archive.first,
      lastComplete,
      whole,
      lastSeven: result.lastSeven,
      laterPartial: result.laterPartial,
    },
    null,
    2,
  ),
);
