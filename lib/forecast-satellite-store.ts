import 'server-only';
import { db } from '../db/index';
import type { SatellitePoint } from './forecast-satellite';

export async function saveSatellitePoints(
  owner: string,
  points: SatellitePoint[],
) {
  if (!points.length) return;
  await db()
    .prepare(`INSERT INTO forecast_satellites(owner,slot_time,received_at,payload)
    SELECT ?,(value->>'slotTime')::timestamptz,(value->>'receivedAt')::timestamptz,value FROM jsonb_array_elements(?::jsonb)
    ON CONFLICT(owner,slot_time) DO NOTHING`)
    .bind(owner, JSON.stringify(points))
    .run();
}
