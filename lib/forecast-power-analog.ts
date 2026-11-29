import type { WeatherHour } from './forecast-model';

type Hour = { start: string; weather: WeatherHour | null };
type Day = { issuedAt: string; hours: Hour[] };
type IrradianceHour = Hour & {
  weather: WeatherHour & { clearSkyIrradiance: number };
};
type WeatherFeatures = {
  start: string;
  clear: number;
  transmission: number;
  neighbourhood: number;
  lowCloud: number;
  fog: number;
};
type HistoricalDay = { date: string; features: Map<number, WeatherFeatures> };

function median(xs: number[]) {
  const values = [...xs].sort((a, b) => a - b),
    middle = Math.floor(xs.length / 2);
  return values.length % 2
    ? values[middle]
    : (values[middle - 1] + values[middle]) / 2;
}
const unit = (v: number) => Math.max(0, Math.min(1, v));
/** Capture only weather available by its own original issue. UTC hour approximates
 * solar time at the fixed plant, including dates on opposite sides of a DST change. */
export function powerAnalogFeatures(day: Day) {
  const result = new Map<number, WeatherFeatures>();
  const validWeather = (h: Hour): h is IrradianceHour =>
    h.weather?.irradianceKind === 'modeled-ghi' &&
    h.weather.start === h.start &&
    Date.parse(h.weather.radiationRunAt ?? '') <= Date.parse(day.issuedAt) &&
    Number.isFinite(h.weather.irradiance) &&
    h.weather.irradiance >= 0 &&
    Number.isFinite(h.weather.clearSkyIrradiance) &&
    h.weather.clearSkyIrradiance! >= 0;
  for (const [i, h] of day.hours.entries()) {
    if (
      !validWeather(h) ||
      h.weather.clearSkyIrradiance < 25 ||
      !Number.isFinite(h.weather.cloudLow) ||
      !Number.isFinite(h.weather.fogCover)
    )
      continue;
    const neighbours = day.hours
      .slice(Math.max(0, i - 1), i + 2)
      .filter(validWeather);
    const sum = (field: 'irradiance' | 'clearSkyIrradiance') =>
      neighbours.reduce((total, n) => total + n.weather[field], 0);
    result.set(new Date(h.start).getUTCHours(), {
      start: h.start,
      clear: h.weather.clearSkyIrradiance,
      transmission: unit(h.weather.irradiance / h.weather.clearSkyIrradiance),
      neighbourhood: unit(sum('irradiance') / sum('clearSkyIrradiance')),
      lowCloud: unit(h.weather.cloudLow! / 100),
      fog: unit(h.weather.fogCover! / 100),
    });
  }
  return result;
}

/** Caller supplies nominated previous-day weather and meter revisions eligible
 * at issuance. A weather tie goes to the more recent date. */
export function predictPowerAnalog(
  base: number,
  acKw: number,
  target: WeatherFeatures | undefined,
  past: HistoricalDay[],
  observations: ReadonlyMap<string, number | null>,
) {
  const matches: { date: string; distance: number; value: number }[] = [];
  if (target && Number.isFinite(acKw) && acKw > 0) {
    const hour = new Date(target.start).getUTCHours();
    for (const previous of past) {
      const other = previous.features.get(hour);
      if (!other) continue;
      const actual = observations.get(other.start);
      if (actual == null || !Number.isFinite(actual) || actual < 0) continue;
      const distance =
        Math.abs(target.transmission - other.transmission) +
        Math.abs(target.neighbourhood - other.neighbourhood) +
        Math.abs(target.lowCloud - other.lowCloud) +
        Math.abs(target.fog - other.fog);
      matches.push({
        date: previous.date,
        distance,
        value: Math.min(acKw, (target.clear * actual) / other.clear),
      });
    }
  }
  const count = matches.length;
  if (count < 5)
    return { analog: base, climate: base, count, dates: [] as string[] };
  matches.sort(
    (a, b) => a.distance - b.distance || b.date.localeCompare(a.date),
  );
  const nearest = matches.slice(0, 5);
  return {
    analog: (base + median(nearest.map((x) => x.value))) / 2,
    climate: (base + median(matches.map((x) => x.value))) / 2,
    count,
    dates: nearest.map((x) => x.date),
  };
}
