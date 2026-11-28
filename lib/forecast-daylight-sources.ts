import { localDate, slotsForDay } from './energy';
import { backtestOrigin } from './forecast-backtest';
import { addDays } from './forecast-model';

export type ArchivedRadiationSource = {
  provider: 'icon' | 'arpege' | 'gfs';
  id: string;
  issuedAt: string;
  configVersion: string;
  status: string;
  runAt: string | null;
  fetchedAt: string | null;
  hours: { start: string; irradiance: number }[] | null;
};

export function selectDaylightIrradianceSources(
  sources: ArchivedRadiationSource[],
  edition: { date: string; issuedAt: string; configVersion: string },
  startHour = 9,
  endHour = 15,
) {
  const origin = Date.parse(edition.issuedAt);
  const expected = slotsForDay(edition.date).filter(
    (s) => s.hour >= startHour && s.hour < endHour,
  );
  const timely =
    Number.isFinite(origin) &&
    edition.date === addDays(localDate(edition.issuedAt), 1) &&
    origin <= Date.parse(backtestOrigin(edition.date).originAt)
      ? sources
          .filter((s) => {
            const run = Date.parse(s.runAt ?? ''),
              receipt = Date.parse(s.fetchedAt ?? ''),
              issue = Date.parse(s.issuedAt);
            return (
              s.status === 'ready' &&
              s.configVersion === edition.configVersion &&
              run <= receipt &&
              receipt <= issue &&
              issue <= origin &&
              localDate(s.issuedAt) === localDate(edition.issuedAt)
            );
          })
          .sort(
            (a, b) =>
              Date.parse(b.issuedAt) - Date.parse(a.issuedAt) ||
              a.id.localeCompare(b.id),
          )
      : [];
  function latest(provider: ArchivedRadiationSource['provider']) {
    for (const s of timely) {
      if (s.provider !== provider || !Array.isArray(s.hours)) continue;
      const selected = new Map<string, number>();
      for (const { start } of expected) {
        const matches = s.hours.filter((h) => h.start === start);
        const ghi = matches[0]?.irradiance;
        if (
          matches.length !== 1 ||
          !Number.isFinite(ghi) ||
          ghi < 0 ||
          ghi > 1800
        )
          break;
        selected.set(start, ghi);
      }
      if (selected.size > 0 && selected.size === expected.length)
        return {
          id: s.id,
          issuedAt: s.issuedAt,
          runAt: s.runAt,
          fetchedAt: s.fetchedAt,
          hours: selected,
        };
    }
    return null;
  }
  return { icon: latest('icon'), arpege: latest('arpege'), gfs: latest('gfs') };
}
