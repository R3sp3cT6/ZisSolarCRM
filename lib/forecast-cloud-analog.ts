import { localDate, slotsForDay } from './energy';
import { backtestOrigin } from './forecast-backtest';
import { cloudDisagreementGhi } from './forecast-cloud-disagreement';
import {
  selectDaylightIrradianceSources,
  type ArchivedRadiationSource,
} from './forecast-daylight-sources';
import { excessDiffuseFraction } from './forecast-diffuse-response';
import { eveningGfsKwh, selectEveningGfs } from './forecast-evening-gfs';
import {
  addDays,
  type ForecastDay,
  type ForecastPayload,
} from './forecast-model';
import {
  powerAnalogFeatures,
  predictPowerAnalog,
} from './forecast-power-analog';
import { PARALLEL_CALIBRATION_VERSION } from './forecast-parallel-calibration';

export const CLOUD_ANALOG_VERSION = 'evening-cloud-analog-v1';
export type PowerAnalogHistory = {
  past: Parameters<typeof predictPowerAnalog>[3];
  observations: ReadonlyMap<string, number | null>;
};
type CloudControl = Pick<
  ForecastPayload,
  'id' | 'issuedAt' | 'config' | 'calibration' | 'hourlyCalibration'
> & {
  recordedAt: string;
  day: ForecastDay;
  parallel: {
    controlId: string;
    status: string;
    date: string;
    version: string;
    hours: {
      start: string;
      controlKwh: number | null;
      cloudKwh: number | null;
      cloudFactor: number;
    }[];
  } | null;
};

export function buildCloudAnalogForecast(
  control: CloudControl,
  sources: ArchivedRadiationSource[],
  asOf: string,
  history: PowerAnalogHistory,
) {
  const { day, config, parallel } = control;
  const deadline = backtestOrigin(day.date).originAt;
  const stamp = Date.parse(asOf);
  if (
    !parallel ||
    parallel.status !== 'ready' ||
    parallel.version !== PARALLEL_CALIBRATION_VERSION ||
    parallel.controlId !== control.id ||
    parallel.date !== day.date ||
    localDate(control.issuedAt) !== addDays(day.date, -1) ||
    !(
      Date.parse(control.issuedAt) <= Date.parse(control.recordedAt) &&
      Date.parse(control.recordedAt) <= stamp &&
      stamp <= Date.parse(deadline)
    )
  )
    return null;
  const slots = slotsForDay(day.date);
  if (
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
  const scope = {
    date: day.date,
    issuedAt: asOf,
    configVersion: config.version,
  };
  const gfs = selectEveningGfs(sources, scope, 9, 16);
  if (!gfs) return null;
  const { icon, arpege } = selectDaylightIrradianceSources(
    sources,
    scope,
    9,
    16,
  );
  const gain =
    control.hourlyCalibration?.status === 'accepted'
      ? control.hourlyCalibration.factor
      : 1;
  const target = powerAnalogFeatures({
    issuedAt: control.issuedAt,
    hours: day.hours,
  });
  const conversion = { config, calibration: control.calibration, gain };
  const provenance = (source: typeof gfs | null) =>
    source && {
      id: source.id,
      runAt: source.runAt,
      fetchedAt: source.fetchedAt,
      issuedAt: source.issuedAt,
    };
  return {
    version: CLOUD_ANALOG_VERSION,
    controlId: control.id,
    date: day.date,
    configVersion: config.version,
    asOf,
    sources: {
      gfs: provenance(gfs),
      icon: provenance(icon),
      arpege: provenance(arpege),
    },
    hours: slots.map(({ start }, i) => {
      const h = day.hours[i],
        b = parallel.hours[i];
      const ghi = gfs.hours.get(start);
      const frozen = { ...h, cloudKwh: b.cloudKwh, cloudFactor: b.cloudFactor };
      const base = eveningGfsKwh(conversion, frozen, ghi);
      const fallback = {
        start,
        baselineKwh: base.candidateKwh,
        candidateKwh: base.candidateKwh,
        applied: false,
        irradiance: null,
        analogDates: [] as string[],
      };
      if (
        !base.applied ||
        base.candidateKwh === null ||
        !h.weather ||
        config.acKw === null
      )
        return fallback;
      const radiation = cloudDisagreementGhi(
        ghi,
        icon?.hours.get(start),
        arpege?.hours.get(start),
        h.weather.clearSkyIrradiance,
      );
      const raw = eveningGfsKwh(conversion, frozen, radiation);
      if (radiation === undefined || !raw.applied || raw.candidateKwh === null)
        return fallback;
      const excess = excessDiffuseFraction(config, h.weather, radiation);
      const weatherKwh = raw.candidateKwh * (1 - 0.25 * excess);
      const analog = predictPowerAnalog(
        base.candidateKwh,
        config.acKw,
        target.get(new Date(start).getUTCHours()),
        history.past,
        history.observations,
      );
      return {
        start,
        baselineKwh: base.candidateKwh,
        candidateKwh: (weatherKwh + analog.analog) / 2,
        applied: true,
        irradiance: radiation,
        analogDates: analog.dates,
      };
    }),
  };
}
export type CloudAnalogForecast = NonNullable<
  ReturnType<typeof buildCloudAnalogForecast>
>;
