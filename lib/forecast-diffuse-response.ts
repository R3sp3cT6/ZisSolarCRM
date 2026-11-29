import { getPosition } from 'suncalc';
import { hasCoordinates } from './forecast-solar';
import type { ForecastConfig, WeatherHour } from './forecast-model';

const radians = Math.PI / 180;

// Hourly Erbs diffuse fraction from GHI divided by extraterrestrial horizontal irradiance.
export function erbsDiffuseFraction(ghi: number, extraterrestrial: number) {
  const kt = Math.min(1, Math.max(0, ghi / extraterrestrial));
  if (kt <= 0.22) return 1 - 0.09 * kt;
  if (kt > 0.8) return 0.165;
  return (
    0.9511 - 0.1604 * kt + 4.388 * kt ** 2 - 16.638 * kt ** 3 + 12.336 * kt ** 4
  );
}

export function excessDiffuseFraction(
  config: ForecastConfig,
  weather: WeatherHour,
  ghi: number,
) {
  const clear = weather.clearSkyIrradiance;
  const start = Date.parse(weather.start);
  if (
    !hasCoordinates(config) ||
    !Number.isFinite(start) ||
    !Number.isFinite(ghi) ||
    ghi < 0 ||
    ghi > 1800 ||
    clear === undefined ||
    !Number.isFinite(clear) ||
    clear <= 0 ||
    weather.irradianceKind !== 'modeled-ghi'
  )
    return 0;
  const day =
    1 +
    Math.floor(
      (start - Date.UTC(new Date(start).getUTCFullYear(), 0, 1)) / 86400000,
    );
  const solarConstant =
    1366.1 * (1 + 0.033 * Math.cos((2 * Math.PI * day) / 365));
  let meanCosine = 0;
  for (let i = 0; i < 6; i++) {
    const sun = getPosition(
      new Date(start + (i + 0.5) * 600000),
      config.latitude!,
      config.longitude!,
    );
    meanCosine += Math.max(0, Math.sin(sun.altitude * radians)) / 6;
  }
  if (meanCosine < 0.065) return 0;
  const horizontal = meanCosine * solarConstant;
  return Math.max(
    0,
    erbsDiffuseFraction(ghi, horizontal) -
      erbsDiffuseFraction(clear, horizontal),
  );
}
