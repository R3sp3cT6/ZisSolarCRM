import { db } from '../db/index.ts';
import { localDate, slotsForDay, validDate } from '../lib/energy.ts';
import { backtestOrigin } from '../lib/forecast-backtest.ts';
import {
  BOUNDED_DAY_AHEAD_SNAPSHOTS,
  dayAheadIssueBounds,
} from '../lib/forecast-day-ahead-sql.ts';
import {
  EVENING_GFS_VERSION,
  selectEveningGfs,
} from '../lib/forecast-evening-gfs.ts';
import { MULTIMODEL_VERSION } from '../lib/forecast-multimodel.ts';
import { PARALLEL_CALIBRATION_VERSION } from '../lib/forecast-parallel-calibration.ts';

const known = (n) => Number.isFinite(n) && n >= 0;
const sameTime = (a, b) => Date.parse(a) === Date.parse(b);

function archivedStatus(edition, slots, now) {
  const { trial: t, cloud, source, day } = edition;
  if (!t) return 'missing';
  const issue = Date.parse(edition.trialIssuedAt);
  const cutoff = Date.parse(backtestOrigin(day.date).originAt);
  const origin = Date.parse(edition.issuedAt);
  const earliestIssue = cutoff - (t.status === 'fallback' ? 5 : 35) * 60_000;
  if (
    edition.version !== 'weather-solar-v3.2' ||
    t.version !== EVENING_GFS_VERSION ||
    t.controlId !== edition.id ||
    t.date !== day.date ||
    t.configVersion !== edition.configVersion ||
    !edition.stampMatches ||
    !sameTime(t.issuedAt, edition.trialIssuedAt) ||
    !sameTime(t.controlIssuedAt, edition.issuedAt) ||
    !sameTime(t.controlRecordedAt, edition.recordedAt) ||
    localDate(t.issuedAt) !== localDate(new Date(cutoff)) ||
    !(
      origin <= Date.parse(edition.recordedAt) &&
      Date.parse(edition.recordedAt) <= issue &&
      earliestIssue <= issue &&
      issue <= Math.min(cutoff, +now)
    ) ||
    cloud?.status !== 'ready' ||
    cloud.controlId !== edition.id ||
    cloud.date !== day.date ||
    cloud.version !== PARALLEL_CALIBRATION_VERSION
  )
    return 'invalid';

  const verifiedSource =
    source?.provider === 'gfs' && source.nativeResolutionHours === 1
      ? selectEveningGfs([source], {
          date: day.date,
          issuedAt: t.issuedAt,
          configVersion: t.configVersion,
        })
      : null;
  if (t.status === 'ready') {
    if (
      !t.source ||
      !verifiedSource ||
      verifiedSource.id !== t.source.id ||
      !sameTime(t.source.issuedAt, verifiedSource.issuedAt) ||
      !sameTime(t.source.runAt, verifiedSource.runAt) ||
      !sameTime(t.source.fetchedAt, verifiedSource.fetchedAt)
    )
      return 'invalid';
  } else if (t.status !== 'fallback' || t.source !== null) {
    return 'invalid';
  }

  const index = (hours) => new Map(hours?.map((h) => [h.start, h]));
  for (const hours of [day.hours, cloud.hours, t.hours]) {
    if (!Array.isArray(hours) || hours.length !== slots.length)
      return 'invalid';
  }
  const official = index(day.hours),
    baseline = index(cloud.hours),
    candidate = index(t.hours);
  for (const { start, hour } of slots) {
    const h = official.get(start),
      b = baseline.get(start),
      g = candidate.get(start);
    if (
      !h ||
      !b ||
      !g ||
      b.controlKwh !== h.productionKwh ||
      g.controlKwh !== h.productionKwh ||
      g.cloudKwh !== b.cloudKwh ||
      g.gfsGhi !== (verifiedSource?.hours.get(start) ?? null) ||
      typeof g.applied !== 'boolean'
    )
      return 'invalid';
    if (g.applied) {
      if (
        t.status !== 'ready' ||
        hour < 8 ||
        hour >= 16 ||
        !known(g.candidateKwh)
      )
        return 'invalid';
    } else if (g.candidateKwh !== b.cloudKwh) return 'invalid';
  }
  return t.status;
}

function sums() {
  return {
    pairedHours: 0,
    appliedHours: 0,
    actualKwh: 0,
    officialErrorKwh: 0,
    cloudErrorKwh: 0,
    gfs09To15ErrorKwh: 0,
    gfsErrorKwh: 0,
  };
}

function addScore(total, h, actual, hour) {
  total.pairedHours++;
  if (h.applied) total.appliedHours++;
  total.actualKwh += actual;
  total.officialErrorKwh += Math.abs(h.controlKwh - actual);
  total.cloudErrorKwh += Math.abs(h.cloudKwh - actual);
  total.gfs09To15ErrorKwh += Math.abs(
    (hour >= 9 && hour < 15 ? h.candidateKwh : h.cloudKwh) - actual,
  );
  total.gfsErrorKwh += Math.abs(h.candidateKwh - actual);
}

function metrics(total) {
  const pct = (n) => (total.actualKwh > 0 ? (100 * n) / total.actualKwh : null);
  return {
    ...total,
    officialWapePercent: pct(total.officialErrorKwh),
    cloudWapePercent: pct(total.cloudErrorKwh),
    gfs09To15WapePercent: pct(total.gfs09To15ErrorKwh),
    gfsWapePercent: pct(total.gfsErrorKwh),
    savedVsCloudKwh: total.cloudErrorKwh - total.gfsErrorKwh,
    savedVs09To15Kwh: total.gfs09To15ErrorKwh - total.gfsErrorKwh,
  };
}

export function scoreArchivedGfs(editions, actuals, now) {
  const all = sums(),
    target = sums(),
    at08 = sums(),
    at15 = sums();
  let officialMeasuredHours = 0,
    dueWithoutArchive = 0;
  const issued = [],
    rejected = [];
  for (const edition of editions) {
    const { day, trial } = edition;
    const slots = slotsForDay(day.date);
    const status = archivedStatus(edition, slots, now);
    const due = Date.parse(backtestOrigin(day.date).originAt) <= +now;
    if (status === 'invalid') rejected.push(day.date);
    if (due && status === 'missing') dueWithoutArchive++;
    const verified = status === 'ready' || status === 'fallback';
    const byStart = new Map(
      verified ? trial.hours.map((h) => [h.start, h]) : [],
    );
    const paired = sums();
    const official = new Map(day.hours.map((h) => [h.start, h]));
    for (const { start, end, hour } of slots) {
      const control = official.get(start),
        actual = actuals.get(start);
      if (
        Date.parse(end) > +now ||
        !known(actual) ||
        !known(control?.productionKwh) ||
        !['weather', 'weather-history'].includes(control.productionSource)
      )
        continue;
      officialMeasuredHours++;
      const candidate = byStart.get(start);
      if (
        !candidate ||
        !known(candidate.cloudKwh) ||
        !known(candidate.candidateKwh)
      )
        continue;
      addScore(paired, candidate, actual, hour);
      addScore(all, candidate, actual, hour);
      if (hour >= 8 && hour < 16) addScore(target, candidate, actual, hour);
      if (hour === 8) addScore(at08, candidate, actual, hour);
      if (hour === 15) addScore(at15, candidate, actual, hour);
    }
    if (verified)
      issued.push({
        date: day.date,
        status,
        issuedAt: trial.issuedAt,
        deadlinePassed: due,
        controlIssuedAt: trial.controlIssuedAt,
        sourceRunAt: trial.source?.runAt ?? null,
        sourceFetchedAt: trial.source?.fetchedAt ?? null,
        pairedHours: paired.pairedHours,
        appliedHours: paired.appliedHours,
      });
  }
  return {
    issued,
    rejectedDates: rejected,
    officialMeasuredHours,
    dueOfficialDatesWithoutLinkedTrial: dueWithoutArchive,
    all: metrics(all),
    window08To16: metrics(target),
    hour08: metrics(at08),
    hour15: metrics(at15),
  };
}

async function main() {
  const month = process.argv[2],
    from = month + '-01';
  if (!validDate(from) || process.argv.length !== 3)
    throw Error('Supply a delivery month in YYYY-MM format.');
  const next = new Date(from + 'T12:00:00Z');
  next.setUTCMonth(next.getUTCMonth() + 1);
  const until = next.toISOString().slice(0, 10);
  const query = async (sql, ...params) =>
    (
      await db()
        .prepare(sql)
        .bind(...params)
        .all()
    ).results;
  let owner = process.env.FUSIONSOLAR_OWNER?.trim();
  if (!owner) {
    const plants = await query(
      "SELECT owner FROM plants WHERE name='ZIS Solar' LIMIT 2",
    );
    if (plants.length !== 1) throw Error('Expected one ZIS Solar plant.');
    owner = plants[0].owner;
  }
  const now = new Date();
  const [editions, readings] = await Promise.all([
    query(
      `${BOUNDED_DAY_AHEAD_SNAPSHOTS}
      SELECT s.id,s.day,s.model_version AS version,s.issued_at::text AS "issuedAt",
        r.inputs->>'recordedAt' AS "recordedAt",r.payload->'config'->>'version' AS "configVersion",
        r.inputs->'parallelCalibration' AS cloud,t.payload AS trial,t.issued_at::text AS "trialIssuedAt",
        ((t.payload->>'issuedAt')::timestamptz=t.issued_at AND (t.inputs->>'recordedAt')::timestamptz=t.issued_at
          AND t.issued_at<=(((s.day->>'date')::date-1+interval '18 hours') AT TIME ZONE 'UTC')) AS "stampMatches",
        CASE WHEN src.id IS NOT NULL THEN jsonb_build_object('id',src.id,'issuedAt',src.issued_at,
          'configVersion',src.payload->>'configVersion','status',src.inputs->'gfs'->>'status',
          'provider',src.inputs->'gfs'->>'provider','nativeResolutionHours',src.inputs->'gfs'->'nativeResolutionHours',
          'hours',src.inputs->'gfs'->'hours',
          'runAt',src.inputs->'gfs'->>'runAt','fetchedAt',src.inputs->'gfs'->>'fetchedAt') END AS source
      FROM day_snapshots s JOIN forecast_runs r ON r.id=s.id
      LEFT JOIN LATERAL (
        SELECT f.payload,f.inputs,f.issued_at FROM forecast_trials f
        WHERE f.owner=r.owner AND f.kind='day-ahead' AND f.model_version=?
          AND f.payload->>'controlId'=s.id AND f.payload->>'date'=s.day->>'date'
          AND f.issued_at>=s.issued_at
        ORDER BY f.issued_at DESC,f.id LIMIT 1
      ) t ON true
      LEFT JOIN forecast_trials src ON src.id=t.payload->'source'->>'id'
        AND src.owner=r.owner AND src.kind='day-ahead' AND src.model_version=?
        AND (src.payload->>'issuedAt')::timestamptz=src.issued_at
      ORDER BY s.day->>'date'`,
      owner,
      ...dayAheadIssueBounds(from, until),
      EVENING_GFS_VERSION,
      MULTIMODEL_VERSION,
    ),
    query(
      'SELECT start,production_kwh FROM readings WHERE owner=? AND start>=? AND start<?',
      owner,
      slotsForDay(from)[0].start,
      slotsForDay(until)[0].start,
    ),
  ]);
  const actuals = new Map(readings.map((r) => [r.start, r.production_kwh]));
  console.log(
    JSON.stringify(
      {
        month,
        checkedAt: now.toISOString(),
        mode: 'prospectively-archived',
        ...scoreArchivedGfs(editions, actuals, now),
      },
      null,
      2,
    ),
  );
}

if (import.meta.main) await main();
