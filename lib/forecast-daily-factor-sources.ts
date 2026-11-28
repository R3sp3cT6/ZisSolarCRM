import 'server-only';
import { db } from '../db/index';
import { MULTIMODEL_VERSION } from './forecast-multimodel';
import { TRIAL_VERSION } from './forecast-trial';
import type { ArchivedRadiationSource } from './forecast-daily-factor-trial';

/** Read immutable source editions only. A live caller can pass its own local
 * midnight as the lower bound and the official issuance instant as the upper. */
export async function readDailyFactorSources(
  owner: string,
  from: string,
  through: string,
) {
  return readArchivedIrradianceSources(owner, from, through, false);
}

export async function readArchivedIrradianceSources(
  owner: string,
  from: string,
  through: string,
  includeNativeGfs = true,
) {
  const { results } = await db()
    .prepare(`WITH sources AS (
    SELECT id, issued_at, payload->>'configVersion' AS "configVersion",
      key.provider,inputs->key.provider AS source
    FROM forecast_trials
    CROSS JOIN LATERAL unnest(CASE WHEN model_version=? THEN ARRAY['icon']::text[]
      WHEN ?::boolean THEN ARRAY['arpege','gfs']::text[] ELSE ARRAY['arpege']::text[] END) AS key(provider)
    WHERE owner=? AND kind='day-ahead' AND model_version IN (?,?)
      AND issued_at >= ?::timestamptz AND issued_at <= ?::timestamptz
      AND (payload->>'issuedAt')::timestamptz=issued_at
  )
  SELECT id,issued_at::text AS "issuedAt","configVersion",provider,source->>'status' AS status,
    source->>'runAt' AS "runAt",source->>'fetchedAt' AS "fetchedAt",source->'hours' AS hours
  FROM sources WHERE source->>'status'='ready'
    AND (provider <> 'gfs' OR (source->>'provider'='gfs' AND source->>'nativeResolutionHours'='1'))
    AND (source->>'runAt')::timestamptz <= (source->>'fetchedAt')::timestamptz
    AND (source->>'fetchedAt')::timestamptz <= issued_at`)
    .bind(
      TRIAL_VERSION,
      includeNativeGfs,
      owner,
      TRIAL_VERSION,
      MULTIMODEL_VERSION,
      from,
      through,
    )
    .all<ArchivedRadiationSource>();
  return results;
}
