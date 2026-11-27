import { validDate } from '../lib/energy.ts';
import { db } from '../db/index.ts';
import {
  readEveningOutcomes,
  scoreEveningOutcomes,
} from '../lib/forecast-evening-calibration.ts';

const month = process.argv[2],
  first = month + '-01';
if (!validDate(first) || process.argv.length !== 3)
  throw Error('Supply one delivery month in YYYY-MM format.');
const next = new Date(first + 'T12:00:00Z');
next.setUTCMonth(next.getUTCMonth() + 1);
let owner = process.env.FUSIONSOLAR_OWNER;
if (!owner?.trim()) {
  const { results } = await db()
    .prepare("SELECT owner FROM plants WHERE name='ZIS Solar' LIMIT 2")
    .all();
  if (results.length !== 1) throw Error('Expected exactly one ZIS Solar plant.');
  owner = results[0].owner;
}
const rows = await readEveningOutcomes(
  owner,
  first,
  next.toISOString().slice(0, 10),
);
const now = new Date();
console.log(
  JSON.stringify(
    { month, checkedAt: now.toISOString(), ...scoreEveningOutcomes(rows, now) },
    null,
    2,
  ),
);
