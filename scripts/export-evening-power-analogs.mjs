import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { db } from '../db/index.ts';
import { dayAheadIssueBounds } from '../lib/forecast-day-ahead-sql.ts';
import {
  readPowerAnalogWeather,
  readPowerAnalogRevisions,
} from '../lib/forecast-power-analog-server.ts';
import { addDays } from '../lib/forecast-model.ts';
import { readArchivedIrradianceSources } from '../lib/forecast-daily-factor-sources.ts';

const [officialPath, output, gfsOutput] = process.argv.slice(2);
assert.ok(
  officialPath && output,
  'Supply frozen official November export and output path',
);
const official = JSON.parse(await readFile(officialPath, 'utf8'));
const plants = await db()
  .prepare("SELECT owner FROM plants WHERE name='ZIS Solar' LIMIT 2")
  .all();
assert.equal(plants.results.length, 1);
const owner = plants.results[0].owner;
const [history, editions] = await Promise.all([
  readPowerAnalogWeather(
    owner,
    addDays(official.first, -31),
    addDays(official.last, 1),
  ),
  readPowerAnalogRevisions(
    owner,
    official.days.map((d) => d.controlId),
  ),
]);
assert.equal(editions.length, official.days.length);
await writeFile(output, JSON.stringify({ history, editions }));
if (gfsOutput) {
  const sources = await readArchivedIrradianceSources(
    owner,
    ...dayAheadIssueBounds(official.first, addDays(official.last, 1)),
  );
  await writeFile(
    gfsOutput,
    JSON.stringify(sources.filter((s) => s.provider === 'gfs')),
  );
}
console.log(
  JSON.stringify({
    weatherDates: history.length,
    snapshots: editions.length,
    revisions: editions.reduce((sum, d) => sum + (d.revisions?.length ?? 0), 0),
  }),
);
