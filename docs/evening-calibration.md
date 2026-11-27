# Evening day-ahead calibration trial

The experiment measures whether calibrating on the latest available previous-day edition improves the hourly production forecast scored on the overview. The control is the official v3.2 hourly forecast issued alongside the trial. The candidate version is `evening-gfs-calibration-v1`.

For each delivery date the overview's selection chooses one snapshot issued on the previous Resen calendar date by 18:00 UTC. Training takes the raw empirical GFS baselines from this selected v3.2 snapshot with matching plant settings. A missing baseline, missing availability timestamp or incompatible edition leaves a gap. Older snapshots and retrospective simulations cannot fill it. Historical snapshots carry their input retrieval time. Newly saved snapshots also carry the database insertion timestamp.

The existing 30-day weighted-median fit, AC cap and chronological validation gate are reused. Each fold admits final-hour measurement revisions received before the training origin. Validation requires at least three days and 30 hours and a relative WAPE improvement of at least 2% over the raw baseline. An accepted fit scales the raw baseline for next-day empirical GFS hours. All other hours and fit outcomes retain the official control prediction. Forecast inputs preserve the candidate, training edition IDs, fit status and shared revision inputs.

For a prospective monthly comparison, run the read-only command below with the application's database configuration. It prints coverage, changed hours and both WAPEs on identical completed hours. The selection occurs before looking for a trial, so a missed latest issue remains missing. Only candidates recorded by the database before or at the cutoff qualify. Unknown measurements are excluded, measured outage zeros count and a zero energy denominator gives a null WAPE.

```sh
node --env-file=.env.local --conditions=react-server --experimental-transform-types --import ./tests/register-ts.mjs scripts/score-evening-calibration.mjs 2026-12
```

Begin assessment with the first full delivery month after release. Report paired hours against eligible official measured hours, both WAPEs and changed hours. A partial month or a month with no changed predictions cannot establish an improvement. The experiment leaves model promotion to a later decision.
