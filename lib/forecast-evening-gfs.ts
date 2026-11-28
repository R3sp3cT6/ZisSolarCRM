import { backtestOrigin } from './forecast-backtest';
import {
  selectDaylightIrradianceSources,
  type ArchivedRadiationSource,
} from './forecast-daylight-sources';
import type { ForecastConfig, ForecastHour } from './forecast-model';
import { weatherAdjustedEnergy, type SolarCalibration } from './forecast-solar';

export const EVENING_GFS_VERSION = 'evening-gfs-hour-cloud-v1';

export function selectEveningGfs(
  sources: ArchivedRadiationSource[],
  edition: { date: string; issuedAt: string; configVersion: string },
  startHour = 8,
  endHour = 16,
) {
  const cycle = Date.parse(backtestOrigin(edition.date).weatherRunAt);
  return selectDaylightIrradianceSources(
    sources.filter(
      (s) => s.provider === 'gfs' && Date.parse(s.runAt ?? '') === cycle,
    ),
    edition,
    startHour,
    endHour,
  ).gfs;
}

type Conversion = {
  config: ForecastConfig;
  calibration: SolarCalibration;
  gain: number;
};
type Hour = Pick<
  ForecastHour,
  'start' | 'productionSource' | 'productionKwh' | 'weather'
> & {
  cloudFactor: number;
  cloudKwh: number | null;
};

export function eveningGfsKwh(
  { config, calibration, gain }: Conversion,
  hour: Hour,
  ghi: number | undefined,
) {
  const fallback = { candidateKwh: hour.cloudKwh, applied: false };
  const { weather, cloudFactor } = hour;
  const cap = config.acKw;
  if (
    ghi === undefined ||
    !Number.isFinite(ghi) ||
    ghi < 0 ||
    ghi > 1800 ||
    hour.productionSource !== 'weather-history' ||
    hour.productionKwh === null ||
    hour.cloudKwh === null ||
    weather?.irradianceKind !== 'modeled-ghi' ||
    weather.start !== hour.start ||
    !Number.isFinite(gain) ||
    gain <= 0 ||
    !Number.isFinite(cloudFactor) ||
    cloudFactor <= 0 ||
    cap === null ||
    !Number.isFinite(cap) ||
    cap <= 0
  )
    return fallback;
  const convert = (irradiance: number) => {
    const base = weatherAdjustedEnergy(
      { ...weather, irradiance },
      config,
      calibration,
    );
    return base === null ? null : Math.min(cap, base * gain);
  };
  const control = convert(weather.irradiance);
  if (
    control === null ||
    Math.abs(control - hour.productionKwh) > 1e-6 ||
    Math.abs(Math.min(cap, control * cloudFactor) - hour.cloudKwh) > 1e-6
  )
    return fallback;
  const converted = convert(ghi);
  if (converted === null || !Number.isFinite(converted)) return fallback;
  return {
    candidateKwh: Math.min(cap, converted * cloudFactor),
    applied: true,
  };
}
