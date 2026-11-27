import { getUser, sameOrigin } from '@/lib/auth';
import { secretMatches } from '@/lib/password';
import { isAdmin } from '@/lib/roles';
import { localDate, validDate } from '@/lib/energy';
import {
  daylightSatelliteSlots,
  fillDaylightSatelliteDay,
  fillRecentDaylightSatellites,
} from '@/lib/forecast-satellite-archive';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';
export const maxDuration = 240;

async function collect(owner: string, day?: string) {
  try {
    const results = day
      ? [await fillDaylightSatelliteDay(owner, day)]
      : await fillRecentDaylightSatellites(owner);
    const archiveComplete = results.every(
      (r) => !r.missing.length && !r.wrongCell,
    );
    return Response.json(
      { archiveComplete, results },
      { status: archiveComplete ? 200 : 502 },
    );
  } catch {
    return Response.json(
      { error: 'Сателитската архива моментално не е достапна.' },
      { status: 503 },
    );
  }
}
export async function GET(request: Request) {
  if (
    !secretMatches(
      request.headers.get('authorization'),
      process.env.CRON_SECRET ? 'Bearer ' + process.env.CRON_SECRET : undefined,
    )
  )
    return new Response('Unauthorized', { status: 401 });
  if (!process.env.FUSIONSOLAR_OWNER)
    return new Response('Plant unavailable', { status: 503 });
  return collect(process.env.FUSIONSOLAR_OWNER);
}
export async function POST(request: Request) {
  if (!sameOrigin(request)) return new Response('Forbidden', { status: 403 });
  const user = await getUser(true);
  if (!user || !isAdmin(user))
    return new Response('Forbidden', { status: 403 });
  const day = new URL(request.url).searchParams.get('day');
  if (
    !day ||
    !validDate(day) ||
    day > localDate() ||
    new Date(day + 'T12:00:00Z').toISOString().slice(0, 10) !== day ||
    Date.parse(daylightSatelliteSlots(day).at(-1)!) > Date.now()
  )
    return new Response('Invalid delivery date', { status: 400 });
  return collect(user.plantOwner, day);
}
