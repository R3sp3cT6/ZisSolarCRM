import 'server-only';
import { db } from '../db/index';
import { localDate, slotsForDay } from './energy';
import { backtestOrigin } from './forecast-backtest';
import { BOUNDED_DAY_AHEAD_SNAPSHOTS } from './forecast-day-ahead-sql';
import { readArchivedIrradianceSources } from './forecast-daily-factor-sources';
import {
  buildCloudAnalogForecast,
  type CloudAnalogForecast,
} from './forecast-cloud-analog';
import { readPowerAnalogHistory } from './forecast-power-analog-server';
import {
  EVENING_GFS_VERSION,
  eveningGfsKwh,
  selectEveningGfs,
} from './forecast-evening-gfs';
import {
  addDays,
  type ForecastPayload,
  type ForecastDay,
} from './forecast-model';
import { runModels } from './forecast-multimodel-server';
import {
  PARALLEL_CALIBRATION_VERSION,
  type makeParallelCalibration,
} from './forecast-parallel-calibration';

type Control = Pick<
  ForecastPayload,
  'id' | 'issuedAt' | 'config' | 'calibration' | 'hourlyCalibration'
> & {
  recordedAt: string;
  day: ForecastDay;
  parallel: ReturnType<typeof makeParallelCalibration>;
};
type Source = ReturnType<typeof selectEveningGfs>;
type Edition = NonNullable<ReturnType<typeof buildEdition>> & {
  issuedAt: string;
  cloudAnalog?: CloudAnalogForecast;
};

function buildEdition(control: Control, source: Source) {
  const { id, parallel, day, config, calibration, hourlyCalibration } = control;
  const slots = slotsForDay(day.date);
  if (
    !parallel ||
    parallel.version !== PARALLEL_CALIBRATION_VERSION ||
    parallel.status !== 'ready' ||
    parallel.controlId !== id ||
    parallel.date !== day.date ||
    slots.length !== day.hours.length ||
    slots.length !== parallel.hours.length ||
    slots.some(
      ({ start }, i) =>
        day.hours[i].start !== start ||
        parallel.hours[i].start !== start ||
        parallel.hours[i].controlKwh !== day.hours[i].productionKwh,
    )
  )
    return null;
  const gain =
    hourlyCalibration?.status === 'accepted' ? hourlyCalibration.factor : 1;
  return {
    version: EVENING_GFS_VERSION,
    date: day.date,
    configVersion: config.version,
    controlId: id,
    controlIssuedAt: control.issuedAt,
    controlRecordedAt: control.recordedAt,
    status: source ? ('ready' as const) : ('fallback' as const),
    source: source
      ? {
          id: source.id,
          issuedAt: source.issuedAt,
          runAt: source.runAt,
          fetchedAt: source.fetchedAt,
        }
      : null,
    hours: slots.map(({ start }, i) => {
      const h = day.hours[i],
        { cloudKwh, cloudFactor } = parallel.hours[i];
      const ghi = source?.hours.get(start);
      return {
        start,
        controlKwh: h.productionKwh,
        cloudKwh,
        cloudFactor,
        gfsGhi: ghi ?? null,
        ...eveningGfsKwh(
          { config, calibration, gain },
          { ...h, cloudKwh, cloudFactor },
          ghi,
        ),
      };
    }),
  };
}

export async function runEveningGfs(owner: string, now = new Date()) {
  if (now.getUTCHours() !== 17 || now.getUTCMinutes() < 25)
    return { status: 'skipped' as const };
  const today = localDate(now),
    date = addDays(today, 1);
  const { originAt: deadline, weatherRunAt: cycle } = backtestOrigin(date);
  const midnight = slotsForDay(today)[0].start;
  const control = await db()
    .prepare(`${BOUNDED_DAY_AHEAD_SNAPSHOTS}
    SELECT s.id,s.day,r.payload->>'issuedAt' AS "issuedAt",
      r.inputs->>'recordedAt' AS "recordedAt", r.inputs->'parallelCalibration' AS parallel,
      r.payload->'config' AS config,r.payload->'calibration' AS calibration,
      r.payload->'hourlyCalibration' AS "hourlyCalibration"
    FROM day_snapshots s JOIN forecast_runs r ON r.id=s.id
    WHERE s.day->>'date'=? AND s.model_version='weather-solar-v3.2'
      AND r.payload->>'version'=s.model_version AND r.payload->>'id'=s.id
      AND (r.payload->>'issuedAt')::timestamptz=s.issued_at
      AND (r.inputs->>'recordedAt')::timestamptz BETWEEN s.issued_at AND ?::timestamptz`)
    .bind(owner, midnight, deadline, date, now.toISOString())
    .first<Control>();
  if (!control || !control.parallel || control.parallel.status !== 'ready')
    return { status: 'waiting' as const, reason: 'control' };

  const runKey = [EVENING_GFS_VERSION, date, control.id].join(':');
  const existing = () =>
    db()
      .prepare(
        'SELECT payload FROM forecast_trials WHERE owner=? AND run_key=?',
      )
      .bind(owner, runKey)
      .first<{ payload: Edition }>();
  const prior = await existing();
  if (prior) return { status: 'existing' as const, payload: prior.payload };

  // Begin the optional historical read alongside the ordinary source lookup;
  // an existing immutable edition above never launches another read.
  const history = readPowerAnalogHistory(owner, {
    controlId: control.id,
    configVersion: control.config.version,
    date,
    issuedAt: control.issuedAt,
  }).catch(() => {
    console.warn('Cloud analog history unavailable');
    return null;
  });
  const lookup = async (asOf: string) => {
    const archives = await readArchivedIrradianceSources(owner, midnight, asOf);
    const source = selectEveningGfs(archives, {
      date,
      issuedAt: asOf,
      configVersion: control.config.version,
    });
    return { source, archives, asOf };
  };
  let lookupResult = await lookup(now.toISOString());
  if (!lookupResult.source) {
    // In summer the 18:20 local collection can precede publication of the 12 UTC run.
    try {
      await runModels(owner, cycle);
    } catch {
      console.warn('Evening GFS collection deferred');
    }
    const afterRefresh = new Date();
    if (afterRefresh.toISOString() > deadline)
      return { status: 'skipped' as const };
    lookupResult = await lookup(afterRefresh.toISOString());
  }
  const { source, archives, asOf } = lookupResult;
  if (!source && now.getUTCMinutes() < 55)
    return { status: 'waiting' as const, reason: 'source' };
  const edition = buildEdition(control, source);
  if (!edition) return { status: 'waiting' as const, reason: 'control' };

  let cloudAnalog: Edition['cloudAnalog'];
  // Keep the primary insert's time at the end of the issuance window and
  // before the function timeout. The extra read normally finishes in parallel.
  const waitMs = Math.min(
    12000,
    Date.parse(deadline) - Date.now() - 15000,
    now.getTime() + 135000 - Date.now(),
  );
  if (waitMs > 0) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const frozen = await Promise.race([
        history,
        new Promise<null>((resolve) => {
          timer = setTimeout(() => resolve(null), waitMs);
        }),
      ]);
      if (frozen)
        cloudAnalog =
          buildCloudAnalogForecast(control, archives, asOf, frozen) ??
          undefined;
    } catch {
      console.warn('Cloud analog forecast omitted');
    } finally {
      clearTimeout(timer);
    }
  }

  // Use the database clock for the irreversible issue, and check the nomination
  // again in this statement in case a newer official run was published meanwhile.
  const saved = await db()
    .prepare(`${BOUNDED_DAY_AHEAD_SNAPSHOTS},
    stamp AS MATERIALIZED (SELECT clock_timestamp() AS at)
    INSERT INTO forecast_trials(id,owner,run_key,issued_at,kind,model_version,payload,inputs)
    SELECT ?,?,?,stamp.at,'day-ahead',?,?::jsonb || jsonb_build_object('issuedAt',stamp.at)
      || CASE WHEN stamp.at>=?::timestamptz THEN ?::jsonb ELSE '{}'::jsonb END,
      jsonb_build_object('deadlineAt',?::timestamptz,'parallelCalibrationVersion',?::text,
        'startHour',8,'endHour',16,'recordedAt',stamp.at)
    FROM stamp JOIN day_snapshots s ON s.id=? AND s.day->>'date'=?
    WHERE stamp.at BETWEEN ?::timestamptz AND ?::timestamptz
      AND stamp.at >= ?::timestamptz AND stamp.at >= ?::timestamptz
    ON CONFLICT(owner,run_key) DO NOTHING RETURNING payload`)
    .bind(
      owner,
      midnight,
      deadline,
      crypto.randomUUID(),
      owner,
      runKey,
      EVENING_GFS_VERSION,
      JSON.stringify(edition),
      asOf,
      JSON.stringify({ cloudAnalog }),
      deadline,
      PARALLEL_CALIBRATION_VERSION,
      control.id,
      date,
      today + (source ? 'T17:25:00Z' : 'T17:55:00Z'),
      deadline,
      control.recordedAt,
      source?.issuedAt ?? control.recordedAt,
    )
    .first<{ payload: Edition }>();
  if (saved) return { status: 'issued' as const, payload: saved.payload };
  const concurrent = await existing();
  return concurrent
    ? { status: 'existing' as const, payload: concurrent.payload }
    : { status: 'waiting' as const, reason: 'deadline-or-new-control' };
}
