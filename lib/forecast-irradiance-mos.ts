import { localDate } from './energy';
import { addDays } from './forecast-model';

export const IRRADIANCE_MOS_WINDOW_DAYS = 45;
export const IRRADIANCE_MOS_VERSION = 'day-ahead-satellite-cloud-mos-v1';

export type MosWeatherHour = {
  start: string;
  issuedAt: string;
  recordedAt: string;
  configVersion: string;
  ghi: number;
  clearSky: number | null;
  cloudLow: number | null;
};

export type MosScan = {
  observationTime: number;
  createdAt: number;
  receivedAt: number;
  ghi: number;
};

export type MosTrainingHour = MosWeatherHour & { scans: MosScan[] };

const finiteBetween = (
  value: number | null,
  min: number,
  max: number,
): value is number =>
  value !== null && Number.isFinite(value) && value >= min && value <= max;

/** Each historical hour supplies at most one measured GHI point. Solving for the
 * median residual of a clear-sky index keeps the correction on a seasonal scale.
 * Missing archived observations leave the actual, as-issued weather unchanged. */
export function estimateDayAheadIrradiance(
  target: MosWeatherHour,
  history: MosTrainingHour[],
) {
  const origin = Date.parse(target.issuedAt);
  const samples: number[] = [];
  const days = new Set<string>();
  const fallback = () => ({
    ghi: target.ghi,
    applied: false,
    days: days.size,
    samples: samples.length,
  });
  if (
    !Number.isFinite(origin) ||
    !finiteBetween(target.ghi, 0, 1800) ||
    !finiteBetween(target.clearSky, 1, 1800) ||
    !finiteBetween(target.cloudLow, 0, 100)
  )
    return fallback();
  const end = localDate(target.issuedAt);
  const firstDay = addDays(end, -IRRADIANCE_MOS_WINDOW_DAYS);
  const targetIndex = target.ghi / target.clearSky;
  for (const h of history) {
    const start = Date.parse(h.start);
    if (
      !Number.isFinite(start) ||
      h.configVersion !== target.configVersion ||
      !(
        Date.parse(h.issuedAt) <= Date.parse(h.recordedAt) &&
        Date.parse(h.recordedAt) < origin
      ) ||
      start + 3600000 >= origin ||
      !finiteBetween(h.clearSky, 1, 1800) ||
      !finiteBetween(h.ghi, 0, 1800) ||
      !finiteBetween(h.cloudLow, 0, 100) ||
      h.cloudLow >= 50 !== target.cloudLow >= 50 ||
      Math.abs(h.ghi / h.clearSky - targetIndex) > 0.25
    )
      continue;
    const day = localDate(h.start);
    if (day < firstDay || day >= end) continue;
    const midpoint = start + 1800000;
    let nearest: MosScan | undefined;
    for (const scan of h.scans) {
      if (
        !(
          scan.observationTime <= scan.createdAt &&
          scan.createdAt <= scan.receivedAt &&
          scan.receivedAt < origin
        ) ||
        !finiteBetween(scan.ghi, 0, 1500) ||
        Math.abs(scan.observationTime - midpoint) > 900000
      )
        continue;
      if (
        !nearest ||
        Math.abs(scan.observationTime - midpoint) <
          Math.abs(nearest.observationTime - midpoint)
      )
        nearest = scan;
    }
    if (!nearest) continue;
    days.add(day);
    samples.push((nearest.ghi - h.ghi) / h.clearSky);
  }
  if (days.size < 5) return fallback();
  samples.sort((a, b) => a - b);
  const middle = Math.floor(samples.length / 2);
  const median =
    samples.length % 2
      ? samples[middle]
      : (samples[middle - 1] + samples[middle]) / 2;
  const correction = Math.max(-0.25, Math.min(0.25, 0.5 * median));
  return {
    ghi: Math.max(0, Math.min(1800, target.ghi + correction * target.clearSky)),
    applied: true,
    days: days.size,
    samples: samples.length,
  };
}
