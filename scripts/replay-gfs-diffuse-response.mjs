// Compare a clear-sky-normalized response to forecast direct and diffuse light.
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { getPosition } from 'suncalc';
import { backtestOrigin } from '../lib/forecast-backtest.ts';
import {
  eveningGfsKwh,
  selectEveningGfs,
} from '../lib/forecast-evening-gfs.ts';
import { weatherAdjustedEnergy } from '../lib/forecast-solar.ts';
import { slotsForDay } from '../lib/energy.ts';
import { selectDaylightIrradianceSources } from '../lib/forecast-daylight-sources.ts';
import { cloudDisagreementGhi } from '../lib/forecast-cloud-disagreement.ts';
import {
  erbsDiffuseFraction,
  excessDiffuseFraction,
} from '../lib/forecast-diffuse-response.ts';

const [officialFile, sourcesFile, validationFrom, lastComplete, outputFile] =
  process.argv.slice(2);
if (!outputFile)
  throw Error(
    'Supply official export, native sources, first validation date, last complete date, and output.',
  );
const read = async (file) => JSON.parse(await readFile(file, 'utf8'));
const [official, sources] = await Promise.all([
  read(officialFile),
  read(sourcesFile),
]);
const rad = Math.PI / 180;
function relativePlaneGain(config, weather, ghi) {
  // An assumed geometry is only a sensitivity for installations without surveyed angles.
  const tilt = (config.tilt ?? 30) * rad;
  // Configured panel azimuth uses south as zero; SunCalc uses true north.
  const azimuth = (180 + (config.azimuth ?? 0)) * rad;
  const clear = weather.clearSkyIrradiance;
  if (!Number.isFinite(clear) || clear <= 0 || !Number.isFinite(ghi))
    return null;
  const stamp = Date.parse(weather.start);
  const year = new Date(stamp).getUTCFullYear();
  const dayOfYear = 1 + Math.floor((stamp - Date.UTC(year, 0, 1)) / 86400000);
  const extra =
    1366.1 * (1 + 0.033 * Math.cos((2 * Math.PI * dayOfYear) / 365));
  let horizontal = 0,
    beam = 0;
  for (let i = 0; i < 6; i++) {
    const sun = getPosition(
      new Date(stamp + (i + 0.5) * 600000),
      config.latitude,
      config.longitude,
    );
    const altitude = sun.altitude * rad;
    if (altitude <= 0) continue;
    horizontal += Math.sin(altitude);
    beam += Math.max(
      0,
      Math.sin(altitude) * Math.cos(tilt) +
        Math.cos(altitude) *
          Math.sin(tilt) *
          Math.cos(sun.azimuth * rad - azimuth),
    );
  }
  if (horizontal / 6 < 0.065) return null;
  const beamRatio = beam / horizontal;
  const toPlane = (g) => {
    const diffuse = erbsDiffuseFraction(g, (extra * horizontal) / 6);
    return (
      (1 - diffuse) * beamRatio +
      (diffuse * (1 + Math.cos(tilt))) / 2 +
      (0.2 * (1 - Math.cos(tilt))) / 2
    );
  };
  return toPlane(ghi) / toPlane(clear);
}
const result = [];
for (const day of official.days) {
  const origin = backtestOrigin(day.date).originAt;
  assert.ok(
    Date.parse(day.issuedAt) <= Date.parse(day.recordedAt) &&
      Date.parse(day.recordedAt) <= Date.parse(origin),
  );
  const scope = {
    date: day.date,
    issuedAt: origin,
    configVersion: day.config.version,
  };
  const source = selectEveningGfs(sources, scope, 9, 16);
  const { icon, arpege } = selectDaylightIrradianceSources(
    sources,
    scope,
    9,
    16,
  );
  assert.deepEqual(
    day.hours.map((h) => h.start),
    slotsForDay(day.date).map((h) => h.start),
  );
  for (const h of day.hours) {
    const ghi = source?.hours.get(h.start);
    const frozen = {
      ...h,
      productionSource: h.source,
      productionKwh: h.official,
    };
    const base = eveningGfsKwh(day, frozen, ghi);
    if (!Number.isFinite(base.candidateKwh)) continue;
    const baseline = base.candidateKwh;
    let tiltOnly = baseline,
      envelope = baseline,
      diffuse = baseline,
      cloudDiffuse = baseline;
    if (base.applied) {
      const ratio = relativePlaneGain(day.config, h.weather, ghi);
      if (ratio !== null) {
        const raw = weatherAdjustedEnergy(
          { ...h.weather, irradiance: ghi },
          day.config,
          day.calibration,
        );
        assert.ok(Number.isFinite(raw));
        tiltOnly =
          0.5 * (baseline + Math.min(day.config.acKw, baseline * ratio));
        envelope = 0.5 * (baseline + Math.min(day.config.acKw, raw * ratio));
      }
      diffuse =
        baseline *
        (1 - 0.25 * excessDiffuseFraction(day.config, h.weather, ghi));
      const combinedGhi = cloudDisagreementGhi(
        ghi,
        icon?.hours.get(h.start),
        arpege?.hours.get(h.start),
        h.weather.clearSkyIrradiance,
      );
      const combined = eveningGfsKwh(day, frozen, combinedGhi);
      if (combined.applied)
        cloudDiffuse =
          combined.candidateKwh *
          (1 -
            0.25 * excessDiffuseFraction(day.config, h.weather, combinedGhi));
    }
    result.push({
      date: day.date,
      start: h.start,
      actual: h.actual,
      baseline,
      tiltOnly,
      envelope,
      diffuse,
      cloudDiffuse,
    });
  }
}
function score(rows, method) {
  const measured = rows.filter((h) => Number.isFinite(h.actual));
  const actual = measured.reduce((s, h) => s + h.actual, 0);
  const error = measured.reduce(
    (s, h) => s + Math.abs(h[method] - h.actual),
    0,
  );
  return {
    hours: measured.length,
    actual,
    error,
    wape: actual > 0 ? (100 * error) / actual : null,
  };
}
const periods = {
  development: result.filter((h) => h.date < validationFrom),
  validation: result.filter(
    (h) => h.date >= validationFrom && h.date <= lastComplete,
  ),
  whole: result.filter((h) => h.date <= lastComplete),
  partial: result.filter((h) => h.date > lastComplete),
};
const scores = Object.fromEntries(
  Object.entries(periods).map(([period, hours]) => [
    period,
    Object.fromEntries(
      ['baseline', 'tiltOnly', 'envelope', 'diffuse', 'cloudDiffuse'].map(
        (k) => [k, score(hours, k)],
      ),
    ),
  ]),
);
await writeFile(outputFile, JSON.stringify({ scores, rows: result }));
console.log(JSON.stringify(scores));
