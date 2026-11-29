// Replay the same forecast builder as the evening job against a fixed export of meter outcomes.
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { db } from '../db/index.ts';
import { localDate, slotsForDay, validDate } from '../lib/energy.ts';
import {
  buildCloudAnalogForecast,
  CLOUD_ANALOG_VERSION,
} from '../lib/forecast-cloud-analog.ts';
import { readArchivedIrradianceSources } from '../lib/forecast-daily-factor-sources.ts';
import { dayAheadIssueBounds } from '../lib/forecast-day-ahead-sql.ts';
import {
  selectEveningGfs,
  eveningGfsKwh,
} from '../lib/forecast-evening-gfs.ts';
import { addDays } from '../lib/forecast-model.ts';
import { PARALLEL_CALIBRATION_VERSION } from '../lib/forecast-parallel-calibration.ts';
import {
  readPowerAnalogWeather,
  readPowerAnalogRevisions,
  preparePowerAnalogHistory,
} from '../lib/forecast-power-analog-server.ts';

const [input, validationStart, lastComplete, output] = process.argv.slice(2);
if (!output || !validDate(validationStart) || !validDate(lastComplete))
  throw Error(
    'Supply official export, first validation date, last complete date, output.',
  );
const archive = JSON.parse(await readFile(input, 'utf8'));
assert.ok(
  validDate(archive.first) &&
    validDate(archive.last) &&
    archive.first <= validationStart &&
    validationStart <= lastComplete &&
    lastComplete <= archive.last &&
    lastComplete < localDate(archive.asOf),
);
const plants = await db()
  .prepare("SELECT owner FROM plants WHERE name='ZIS Solar' LIMIT 2")
  .all();
assert.equal(plants.results.length, 1);
const owner = plants.results[0].owner;
const [sources, past, editions] = await Promise.all([
  readArchivedIrradianceSources(
    owner,
    ...dayAheadIssueBounds(archive.first, addDays(archive.last, 1)),
  ),
  readPowerAnalogWeather(owner, addDays(archive.first, -30), archive.last),
  readPowerAnalogRevisions(
    owner,
    archive.days.map((d) => d.controlId),
  ),
]);
const rows = [];
const trials = [];
for (const day of archive.days) {
  const hours = day.hours.map((h) => ({
    start: h.start,
    productionSource: h.source,
    productionKwh: h.official,
    weather: h.weather,
  }));
  const control = {
    id: day.controlId,
    issuedAt: day.issuedAt,
    recordedAt: day.recordedAt,
    config: day.config,
    calibration: day.calibration,
    hourlyCalibration: { status: 'accepted', factor: day.gain },
    day: { date: day.date, hours },
    parallel: {
      controlId: day.controlId,
      date: day.date,
      version: PARALLEL_CALIBRATION_VERSION,
      status: 'ready',
      hours: day.hours.map((h) => ({
        start: h.start,
        controlKwh: h.official,
        cloudKwh: h.cloudKwh,
        cloudFactor: h.cloudFactor,
      })),
    },
  };
  const history = preparePowerAnalogHistory(
    {
      controlId: day.controlId,
      configVersion: day.config.version,
      date: day.date,
      issuedAt: day.issuedAt,
    },
    past,
    editions,
  );
  const eve = addDays(day.date, -1);
  let candidate = null;
  for (const time of ['17:25', '17:55']) {
    const asOf = eve + 'T' + time + ':00.000Z';
    if (
      !history ||
      (time === '17:25' &&
        !selectEveningGfs(sources, {
          date: day.date,
          issuedAt: asOf,
          configVersion: day.config.version,
        }))
    )
      continue;
    candidate = buildCloudAnalogForecast(control, sources, asOf, history);
    if (candidate) break;
  }
  trials.push({
    date: day.date,
    controlId: day.controlId,
    asOf: candidate?.asOf ?? null,
    sources: candidate?.sources ?? null,
  });
  const cutoff = eve + 'T18:00:00.000Z';
  const gfs = selectEveningGfs(
    sources,
    { date: day.date, issuedAt: cutoff, configVersion: day.config.version },
    9,
    16,
  );
  assert.deepEqual(
    hours.map((h) => h.start),
    slotsForDay(day.date).map((s) => s.start),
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
    const base = eveningGfsKwh(
      day,
      { ...hours[i], cloudKwh: h.cloudKwh, cloudFactor: h.cloudFactor },
      gfs?.hours.get(h.start),
    ).candidateKwh;
    const slot = candidate?.hours[i];
    const prediction = slot?.candidateKwh ?? base;
    assert.ok(Number.isFinite(prediction) && Number.isFinite(base));
    if (h.localHour < 9 || h.localHour >= 16)
      assert.equal(prediction, h.cloudKwh);
    rows.push({
      date: day.date,
      start: h.start,
      hour: h.localHour,
      actual: h.actual,
      base,
      candidate: prediction,
      applied: slot?.applied ?? false,
      analogs: slot?.analogDates?.length ?? 0,
    });
  }
}
function score(subset) {
  const sum = (fn) => subset.reduce((s, h) => s + fn(h), 0);
  const energy = sum((h) => h.actual);
  const before = sum((h) => Math.abs(h.base - h.actual)),
    after = sum((h) => Math.abs(h.candidate - h.actual));
  return {
    hours: subset.length,
    applied: sum((h) => Number(h.applied)),
    fiveAnalogs: sum((h) => Number(h.analogs === 5)),
    actualKwh: energy,
    baselineErrorKwh: before,
    errorKwh: after,
    savedKwh: before - after,
    baselineWape: energy > 0 ? (100 * before) / energy : null,
    wape: energy > 0 ? (100 * after) / energy : null,
  };
}
const completed = rows.filter((h) => h.date <= lastComplete);
const by = (key) =>
  Object.fromEntries(
    [...Map.groupBy(completed, (h) => h[key])].map(([value, subset]) => [
      value,
      score(subset),
    ]),
  );
const summary = {
  complete: score(completed),
  development: score(completed.filter((h) => h.date < validationStart)),
  validation: score(completed.filter((h) => h.date >= validationStart)),
  partial: score(rows.filter((h) => h.date > lastComplete)),
};
await writeFile(
  output,
  JSON.stringify(
    {
      version: CLOUD_ANALOG_VERSION,
      asOf: archive.asOf,
      validationStart,
      lastComplete,
      summary,
      byHour: by('hour'),
      byDay: by('date'),
      trials,
      rows,
    },
    null,
    2,
  ),
);
console.log(JSON.stringify(summary));
