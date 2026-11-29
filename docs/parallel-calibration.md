# Day-ahead parallel test

Each eligible v3.2 forecast archives its official production and two alternative hourly series in the same immutable database insert. The archive field is `inputs.parallelCalibration`. The forecast shown to operators remains v3.2.

Both candidates use the 14 completed local days preceding the issue day. They use the prior official day-ahead forecasts with the matching plant configuration and the meter revisions available to the issuing run. Per local hour, at least five distinct training days are required. The forecast-energy-weighted median of measured divided by forecast energy is shrunk halfway toward one and limited to 0.70–1.30. The cloud variant fits the same rule within the forecast low-cloud band (below 50% or at least 50%) and uses the hour-only factor when the band has insufficient samples. All predictions respect the archived AC limit.

## Measuring new forecasts

Run from the repository on Node 24 in the authorized production environment.

```sh
node --conditions=react-server --experimental-transform-types --import ./tests/register-ts.mjs scripts/score-parallel-calibration.mjs 2026-11
```

The scorer selects the latest official edition issued the previous local day by 18:00 UTC. It checks the trial identity, scope and archive timestamp against that deadline and scores all three series on identical completed intervals with final metered production. `issuedTrialDates` includes an eligible issue even if delivery has yet to begin. `pairedHours` and `officialMeasuredHours` show coverage. A null WAPE means the matched denominator is zero. Use `--replay` to reconstruct candidates from historical inputs for research. The replay is read-only.

## Evening GFS parallel forecast

For the eight intervals starting at 08:00 through 15:00 in Resen, the challenger uses the previous day's native hourly GFS 12:00 UTC run. It converts that irradiance to kWh using the official edition's plant parameters, weather, accepted daily multiplier and saved hour/low-cloud correction. Other hours keep the saved hour/low-cloud forecast. The archive links the challenger to its official forecast ID and the source collection that supplied the GFS hours.

The dedicated production job runs at 17:25 and 17:55 UTC. A second invocation can retry before the 18:00 UTC deadline. If the source is missing at the final attempt, the stored fallback carries the hour/low-cloud forecast. The official forecast continues to supply the operator view.

Read the results of forecasts actually issued for a delivery month on Node 24 in the authorized production environment.

```sh
node --conditions=react-server --experimental-transform-types --import ./tests/register-ts.mjs scripts/score-evening-gfs.mjs 2026-11
```

This read-only command verifies the evening trial against the latest eligible official edition, its archived low-cloud correction and the native 12 UTC GFS source record. The `issued` list includes forecasts awaiting delivery and marks any archived fallback. Dates issued before the trial began count towards `dueOfficialDatesWithoutLinkedTrial`. The `all` block compares the official series, low-cloud correction, and two GFS windows on identical final meter hours. The six-hour comparison retains the archived cloud forecast outside 09:00–15:00 local. The extended trial uses 08:00–16:00. The `hour08` and `hour15` blocks show each extra interval’s contribution in kWh. Positive `savedVs09To15Kwh` means the extended window reduced absolute error. A null WAPE means the paired production total is zero.

## Combined seven-hour candidate

The evening job can also archive `payload.cloudAnalog`, version `evening-cloud-analog-v1`. Its seven-hour comparison uses the saved hour/low-cloud forecast at 08:00 and all other hours outside 09:00–16:00. The monthly evening GFS command above reports its own paired coverage, seven-hour GFS reference and WAPE under `cloudAnalog`. It reconstructs the candidate from the selected source archives and the original control's frozen meter revisions before counting it. Historical rows with no candidate contribute only to the original evening comparison. A slow or unavailable optional history read can leave the candidate absent for an issue. [November validation](november-evening-gfs.md)

## Checking the daily multiplier and satellite archive

```sh
node --conditions=react-server --experimental-transform-types --import ./tests/register-ts.mjs scripts/replay-daily-factor.mjs 2026-11
node --conditions=react-server --experimental-transform-types --import ./tests/register-ts.mjs scripts/diagnose-daylight-irradiance.mjs 2026-11-01 2026-11-27
```

The first command evaluates the fixed two-source multiplier test with the independent forecasts available at the original issue time. The second isolates the effect of substituting observed satellite irradiance after delivery. It reports matched-hour WAPE and full-period WAPE with the official forecast retained outside the matched hours. An optional final ISO receipt cutoff reconstructs the satellite coverage at an earlier time.

The satellite archive job runs at 16:45 and 18:45 UTC and fills the plant's 09:00–15:00 local window with its interpolation brackets. The source is LSA SAF MDSSFTD. Existing rows keep their first receipt, raw source and quality flag. A completed hour requires all twelve five-minute midpoint estimates to have both valid satellite brackets. The provider can omit a scan or reject it during quality control.
