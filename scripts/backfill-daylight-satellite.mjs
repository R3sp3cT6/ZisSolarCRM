import { db } from '../db/index.ts';
import {
  daylightSatelliteSlots,
  fillDaylightSatelliteDay,
} from '../lib/forecast-satellite-archive.ts';

const [first, last] = process.argv.slice(2);
daylightSatelliteSlots(first);
daylightSatelliteSlots(last);
const from = Date.parse(first + 'T12:00Z'),
  to = Date.parse(last + 'T12:00Z');
if (
  from > to ||
  to - from > 31 * 86400000 ||
  Date.parse(daylightSatelliteSlots(last).at(-1)) > Date.now()
)
  throw Error('Supply up to 32 completed local daylight windows');
const plants = (
  await db().prepare("SELECT owner FROM plants WHERE name='ZIS Solar'").all()
).results;
if (plants.length !== 1) throw Error('Expected one configured ZIS Solar plant');
let daysWithGaps = 0;
for (let t = from; t <= to; t += 86400000) {
  const day = new Date(t).toISOString().slice(0, 10);
  const result = await fillDaylightSatelliteDay(plants[0].owner, day);
  console.log(JSON.stringify(result));
  if (result.missing.length || result.wrongCell) daysWithGaps++;
}
console.log(JSON.stringify({ first, last, daysWithGaps }));
if (daysWithGaps) process.exitCode = 2;
