import { localDate, slotsForDay } from './energy';
import { backtestOrigin } from './forecast-backtest';
import { addDays, type ForecastPayload } from './forecast-model';

export const DAILY_FACTOR_TRIAL_VERSION = 'daylight-consensus-factor-v1';

export type ArchivedRadiationSource = {
  provider: 'icon' | 'arpege';
  id: string;
  issuedAt: string;
  configVersion: string;
  status: string;
  runAt: string | null;
  fetchedAt: string | null;
  hours: { start: string; irradiance: number }[] | null;
};

const validIrradiance = (value: number | undefined): value is number =>
  typeof value === 'number' &&
  Number.isFinite(value) &&
  value >= 0 &&
  value <= 1800;

function sixHourSum(
  expected: string[],
  hours: { start: string; irradiance: number | undefined }[],
) {
  let total = 0;
  for (const start of expected) {
    const matches = hours.filter((h) => h.start === start);
    if (matches.length !== 1 || !validIrradiance(matches[0].irradiance))
      return null;
    total += matches[0].irradiance;
  }
  return total;
}

/** Both independent raw GHI sources must exceed the official 09–15 radiation by
 * 10% on the same complete set of six one-hour intervals. The observation and
 * production of the delivery day play no part in this shadow decision. */
export function makeDailyFactorTrial(
  forecast: ForecastPayload,
  sources: ArchivedRadiationSource[],
) {
  const day = forecast.days[0];
  const origin = Date.parse(forecast.issuedAt);
  if (
    !Number.isFinite(origin) ||
    !day ||
    forecast.version !== 'weather-solar-v3.2' ||
    day.date !== addDays(localDate(forecast.issuedAt), 1) ||
    origin > Date.parse(backtestOrigin(day.date).originAt)
  )
    return null;

  const expected = slotsForDay(day.date)
    .filter((s) => s.hour >= 9 && s.hour < 15)
    .map((s) => s.start);
  const official = sixHourSum(
    expected,
    day.hours.map((h) => ({
      start: h.start,
      irradiance:
        h.weather?.irradianceKind === 'modeled-ghi'
          ? h.weather.irradiance
          : undefined,
    })),
  );
  const timely = sources
    .filter((s) => {
      const published = Date.parse(s.issuedAt),
        run = Date.parse(s.runAt ?? ''),
        receipt = Date.parse(s.fetchedAt ?? '');
      return (
        s.status === 'ready' &&
        s.configVersion === forecast.config.version &&
        run <= receipt &&
        receipt <= published &&
        published <= origin &&
        localDate(s.issuedAt) === localDate(forecast.issuedAt)
      );
    })
    .sort(
      (a, b) =>
        Date.parse(b.issuedAt) - Date.parse(a.issuedAt) ||
        a.id.localeCompare(b.id),
    );
  const evidence = (provider: ArchivedRadiationSource['provider']) => {
    for (const s of timely) {
      if (s.provider !== provider || !Array.isArray(s.hours)) continue;
      const irradiationWhM2 = sixHourSum(expected, s.hours);
      if (irradiationWhM2 !== null)
        return {
          id: s.id,
          runAt: s.runAt,
          fetchedAt: s.fetchedAt,
          issuedAt: s.issuedAt,
          irradiationWhM2,
        };
    }
    return null;
  };
  const icon = evidence('icon'),
    arpege = evidence('arpege');
  const factor = forecast.hourlyCalibration?.factor;
  const ac = forecast.config.acKw;
  const applied =
    official !== null &&
    official > 0 &&
    icon !== null &&
    arpege !== null &&
    icon.irradiationWhM2 >= 1.1 * official &&
    arpege.irradiationWhM2 >= 1.1 * official &&
    forecast.hourlyCalibration?.status === 'accepted' &&
    typeof factor === 'number' &&
    factor >= 0.7 &&
    factor < 1 &&
    ac !== null &&
    Number.isFinite(ac) &&
    ac > 0;
  const candidateFactor = applied ? (1 + factor) / 2 : (factor ?? null);
  return {
    version: DAILY_FACTOR_TRIAL_VERSION,
    controlId: forecast.id,
    date: day.date,
    officialWhM2: official,
    icon,
    arpege,
    controlFactor: factor ?? null,
    candidateFactor,
    applied,
    hours: day.hours.map((h) => {
      const base = h.baseProductionKwh;
      const replace =
        applied &&
        h.productionSource === 'weather-history' &&
        h.weather?.irradianceKind === 'modeled-ghi' &&
        typeof base === 'number' &&
        Number.isFinite(base) &&
        base >= 0 &&
        h.productionKwh !== null;
      return {
        start: h.start,
        controlKwh: h.productionKwh,
        candidateKwh: replace
          ? Math.min(ac!, base * candidateFactor!)
          : h.productionKwh,
      };
    }),
  };
}
