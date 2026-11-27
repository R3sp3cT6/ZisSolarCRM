import { db } from '../db/index.ts';
import { localDate, slotsForDay, validDate } from '../lib/energy.ts';
import {
  BOUNDED_DAY_AHEAD_SNAPSHOTS,
  dayAheadIssueBounds,
} from '../lib/forecast-day-ahead-sql.ts';
import {
  makeParallelCalibration,
  readParallelBaselines,
} from '../lib/forecast-parallel-calibration.ts';
import { scoreParallelEditions } from '../lib/forecast-parallel-score.ts';

const [month, option] = process.argv.slice(2);
const from = month + '-01';
if (
  !validDate(from) ||
  (option !== undefined && option !== '--replay') ||
  process.argv.length > 4
)
  throw Error('Supply a delivery month YYYY-MM and optionally --replay.');
const replay = option === '--replay';
const next = new Date(from + 'T12:00:00Z');
next.setUTCMonth(next.getUTCMonth() + 1);
const until = next.toISOString().slice(0, 10);
const now = new Date();
const query = async (sql, ...args) =>
  (
    await db()
      .prepare(sql)
      .bind(...args)
      .all()
  ).results;
let owner = process.env.FUSIONSOLAR_OWNER?.trim();
if (!owner) {
  const plants = await query(
    "SELECT owner FROM plants WHERE name='ZIS Solar' LIMIT 2",
  );
  if (plants.length !== 1) throw Error('Expected exactly one ZIS Solar plant.');
  owner = plants[0].owner;
}
const [runs, readings] = await Promise.all([
  query(
    `${BOUNDED_DAY_AHEAD_SNAPSHOTS}
    SELECT s.id,s.day,s.model_version AS version,s.issued_at::text AS "issuedAt",r.payload->'config' AS config,
      r.inputs->>'recordedAt' AS "recordedAt",r.inputs->>'retrievedAt' AS "retrievedAt",
      r.inputs->'parallelCalibration' AS trial
    FROM day_snapshots s JOIN forecast_runs r ON r.id=s.id
    ORDER BY s.day->>'date'`,
    owner,
    ...dayAheadIssueBounds(from, until),
  ),
  query(
    `SELECT start,production_kwh FROM readings WHERE owner=? AND start>=? AND start<?`,
    owner,
    slotsForDay(from)[0].start,
    slotsForDay(until)[0].start,
  ),
]);
const actuals = new Map(readings.map((r) => [r.start, r.production_kwh]));
const editions = [];
for (const run of runs) {
  const { date, hours } = run.day;
  // Unmeasured future days belong to the live issuance count, never to historical results.
  if (replay && date > localDate(now)) continue;
  let trial = run.trial;
  let recordedAt = run.recordedAt;
  if (replay) {
    recordedAt ??= run.retrievedAt;
    const origin = new Date(run.issuedAt);
    const [history, inputs] = await Promise.all([
      readParallelBaselines(owner, run.config, origin),
      query(
        `SELECT inputs->'hourlyCalibrationInputs'->'revisions' AS revisions
        FROM forecast_runs WHERE owner=? AND id=?`,
        owner,
        run.id,
      ),
    ]);
    trial = makeParallelCalibration(
      {
        id: run.id,
        version: run.version,
        config: run.config,
        issuedAt: origin.toISOString(),
        days: [run.day],
      },
      history,
      inputs[0]?.revisions ?? null,
    );
  }
  editions.push({
    id: run.id,
    date,
    hours,
    issuedAt: run.issuedAt,
    recordedAt,
    trial,
  });
}
const { issuedTrialDates, ...score } = scoreParallelEditions(
  editions,
  actuals,
  now,
);
console.log(
  JSON.stringify(
    {
      month,
      checkedAt: now.toISOString(),
      mode: replay ? 'retrospective-as-of-replay' : 'prospectively-archived',
      ...(replay ? { replayedDates: issuedTrialDates } : { issuedTrialDates }),
      ...score,
    },
    null,
    2,
  ),
);
