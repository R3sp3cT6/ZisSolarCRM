import { satelliteScanOffset } from '../lib/forecast-satellite-nowcast.ts';

// Integrate twelve five-minute midpoint samples. Each needs both 15-minute bounding observations.
export function meanSatelliteGhi(satellite, start, config) {
  const firstPoint = satellite.get(start);
  if (!firstPoint || config.latitude == null || config.longitude == null)
    return null;
  const valid = (p) =>
    p &&
    ['good', 'night'].includes(p.quality) &&
    Number.isFinite(p.ghi) &&
    p.ghi >= 0 &&
    p.ghi <= 1500 &&
    Math.abs(p.lat - config.latitude) <= 0.026 &&
    Math.abs(p.lon - config.longitude) <= 0.026 &&
    Math.abs(p.lat - firstPoint.lat) < 1e-5 &&
    Math.abs(p.lon - firstPoint.lon) < 1e-5;
  const offset = satelliteScanOffset(firstPoint.lat, firstPoint.lon) * 1000;
  let sum = 0;
  for (let i = 0; i < 12; i++) {
    const nominal = start + (i + 0.5) * 300000 - offset;
    const before = Math.floor(nominal / 900000) * 900000;
    const a = satellite.get(before),
      b = satellite.get(before + 900000);
    if (!valid(a) || !valid(b)) return null;
    sum += a.ghi + ((b.ghi - a.ghi) * (nominal - before)) / 900000;
  }
  return sum / 12;
}
