import { localDate } from './energy';
import { PARALLEL_CALIBRATION_VERSION } from './forecast-parallel-calibration';

type Series = 'controlKwh' | 'hourKwh' | 'cloudKwh';
type Values = Record<Series, number | null>;
type TrialHour = Values & { start: string };
type Trial = {
  version: string;
  controlId: string;
  date: string;
  status: string;
  hours: TrialHour[];
};
export type ParallelEdition = {
  id: string;
  issuedAt: string;
  recordedAt: string | null;
  date: string;
  hours: {
    start: string;
    productionKwh: number | null;
    productionSource: string;
  }[];
  trial: Trial | null;
};

const known = (v: number | null | undefined): v is number =>
  typeof v === 'number' && Number.isFinite(v) && v >= 0;
const series = ['controlKwh', 'hourKwh', 'cloudKwh'] as const;

export function scoreParallelEditions(
  editions: ParallelEdition[],
  actuals: ReadonlyMap<string, number | null>,
  now: Date,
) {
  const ae = { controlKwh: 0, hourKwh: 0, cloudKwh: 0 };
  let officialMeasuredHours = 0,
    pairedHours = 0,
    actualKwh = 0;
  let officialMeasuredKwh = 0,
    officialMeasuredErrorKwh = 0;
  let hourChanges = 0,
    cloudChanges = 0;
  const issuedTrialDates: string[] = [];
  for (const e of editions) {
    const cutoff = Date.parse(e.date + 'T18:00:00Z') - 86400000;
    const issued = Date.parse(e.issuedAt);
    const recorded = Date.parse(e.recordedAt ?? '');
    const t = e.trial;
    const eligible =
      t?.status === 'ready' &&
      t.version === PARALLEL_CALIBRATION_VERSION &&
      t.controlId === e.id &&
      t.date === e.date &&
      localDate(e.issuedAt) === localDate(new Date(cutoff)) &&
      issued <= recorded &&
      recorded <= Math.min(cutoff, +now);
    const byStart = new Map<string, TrialHour>();
    if (eligible && Array.isArray(t.hours)) {
      for (const h of t.hours) byStart.set(h.start, h);
      if (byStart.size !== t.hours.length) byStart.clear();
      if (byStart.size) issuedTrialDates.push(e.date);
    }
    for (const h of e.hours) {
      if (
        !['weather', 'weather-history'].includes(h.productionSource) ||
        localDate(h.start) !== e.date ||
        Date.parse(h.start) + 3600000 > +now
      )
        continue;
      const a = actuals.get(h.start);
      if (!known(a) || !known(h.productionKwh)) continue;
      officialMeasuredHours++;
      officialMeasuredKwh += a;
      officialMeasuredErrorKwh += Math.abs(h.productionKwh - a);
      const candidate = byStart.get(h.start);
      if (
        !candidate ||
        h.productionKwh !== candidate.controlKwh ||
        !known(candidate.hourKwh) ||
        !known(candidate.cloudKwh)
      )
        continue;
      pairedHours++;
      actualKwh += a;
      if (candidate.hourKwh !== h.productionKwh) hourChanges++;
      if (candidate.cloudKwh !== h.productionKwh) cloudChanges++;
      for (const name of series) ae[name] += Math.abs(candidate[name]! - a);
    }
  }
  const metric = (key: Series) => ({
    absoluteErrorKwh: ae[key],
    wapePercent: actualKwh > 0 ? (100 * ae[key]) / actualKwh : null,
    savedVsControlKwh: ae.controlKwh - ae[key],
  });
  return {
    issuedTrialDates,
    officialMeasuredHours,
    pairedHours,
    actualKwh,
    hourChanges,
    cloudChanges,
    allOfficialWapePercent:
      officialMeasuredKwh > 0
        ? (100 * officialMeasuredErrorKwh) / officialMeasuredKwh
        : null,
    official: metric('controlKwh'),
    hour: metric('hourKwh'),
    hourAndCloud: metric('cloudKwh'),
  };
}
