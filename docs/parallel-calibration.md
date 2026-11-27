# Day-ahead parallel test

Each eligible v3.2 forecast archives its official production and two alternative hourly series in the same immutable database insert. The archive field is `inputs.parallelCalibration`. The forecast shown to operators remains v3.2.

Both candidates use the 14 completed local days preceding the issue day. They use the prior official day-ahead forecasts with the matching plant configuration and the meter revisions available to the issuing run. Per local hour, at least five distinct training days are required. The forecast-energy-weighted median of measured divided by forecast energy is shrunk halfway toward one and limited to 0.70–1.30. The cloud variant fits the same rule within the forecast low-cloud band (below 50% or at least 50%) and uses the hour-only factor when the band has insufficient samples. All predictions respect the archived AC limit.

## Measuring new forecasts

Run from the repository on Node 24 in the authorized production environment.

```sh
node --conditions=react-server --experimental-transform-types --import ./tests/register-ts.mjs scripts/score-parallel-calibration.mjs 2026-11
```

The scorer selects the latest official edition issued the previous local day by 18:00 UTC. It checks the trial identity, scope and archive timestamp against that deadline and scores all three series on identical completed intervals with final metered production. `issuedTrialDates` includes an eligible issue even if delivery has yet to begin. `pairedHours` and `officialMeasuredHours` show coverage. A null WAPE means the matched denominator is zero. Use `--replay` to reconstruct candidates from historical inputs for research. The replay is read-only.

## Checking the daily multiplier and satellite archive

```sh
node --conditions=react-server --experimental-transform-types --import ./tests/register-ts.mjs scripts/replay-daily-factor.mjs 2026-11
node --conditions=react-server --experimental-transform-types --import ./tests/register-ts.mjs scripts/diagnose-daylight-irradiance.mjs 2026-11-01 2026-11-27
```

The first command evaluates the fixed two-source multiplier test with the independent forecasts available at the original issue time. The second isolates the effect of substituting observed satellite irradiance after delivery. It reports matched-hour WAPE and full-period WAPE with the official forecast retained outside the matched hours. An optional final ISO receipt cutoff reconstructs the satellite coverage at an earlier time.

The satellite archive job runs at 16:45 and 18:45 UTC and fills the plant's 09:00–15:00 local window with its interpolation brackets. The source is LSA SAF MDSSFTD. Existing rows keep their first receipt, raw source and quality flag. A completed hour requires all twelve five-minute midpoint estimates to have both valid satellite brackets. The provider can omit a scan or reject it during quality control.
