function validGhi(value: number | undefined): value is number {
  return (
    value !== undefined && Number.isFinite(value) && value >= 0 && value <= 1800
  );
}

/**
 * Candidate hourly GHI, in W/m². The three sources must already have been
 * selected for the same UTC delivery slot at the forecast's issuance cutoff.
 */
export function cloudDisagreementGhi(
  gfs: number | undefined,
  icon: number | undefined,
  arpege: number | undefined,
  clearSky: number | null | undefined,
): number | undefined {
  if (!validGhi(gfs)) return undefined;
  if (
    !validGhi(icon) ||
    !validGhi(arpege) ||
    clearSky == null ||
    !Number.isFinite(clearSky) ||
    clearSky <= 0
  )
    return gfs;
  const [low, middle, high] = [gfs, icon, arpege].sort((a, b) => a - b);
  return high - low >= 0.3 * clearSky ? (low + middle) / 2 : gfs;
}
