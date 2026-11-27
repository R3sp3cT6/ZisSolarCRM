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
  const { results } = await db()
    .prepare(`WITH sources AS (
    SELECT id, issued_at, payload->>'configVersion' AS "configVersion",
      CASE WHEN model_version=? THEN 'icon' ELSE 'arpege' END AS provider,
      CASE WHEN model_version=? THEN inputs->'icon' ELSE inputs->'arpege' END AS source
    FROM forecast_trials
    WHERE owner=? AND kind='day-ahead' AND model_version IN (?,?)
      AND issued_at >= ?::timestamptz AND issued_at <= ?::timestamptz
      AND (payload->>'issuedAt')::timestamptz=issued_at
  )
  SELECT id,issued_at::text AS "issuedAt","configVersion",provider,source->>'status' AS status,
    source->>'runAt' AS "runAt",source->>'fetchedAt' AS "fetchedAt",source->'hours' AS hours
  FROM sources WHERE source->>'status'='ready'
    AND (source->>'runAt')::timestamptz <= (source->>'fetchedAt')::timestamptz
    AND (source->>'fetchedAt')::timestamptz <= issued_at`)
    .bind(
      TRIAL_VERSION,
      TRIAL_VERSION,
      owner,
      TRIAL_VERSION,
      MULTIMODEL_VERSION,
      from,
      through,
    )
    .all<ArchivedRadiationSource>();
  return results;
}
