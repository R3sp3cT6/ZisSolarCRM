import { secretMatches } from '@/lib/password';
import { runEveningGfs } from '@/lib/forecast-evening-gfs-server';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';
export const maxDuration = 150;

export async function GET(request: Request) {
  if (
    !secretMatches(
      request.headers.get('authorization'),
      process.env.CRON_SECRET ? 'Bearer ' + process.env.CRON_SECRET : undefined,
    )
  )
    return new Response('Unauthorized', { status: 401 });
  const owner = process.env.FUSIONSOLAR_OWNER;
  if (!owner) return new Response('Plant unavailable', { status: 503 });
  try {
    const result = await runEveningGfs(owner);
    return Response.json(
      {
        status: result.status,
        reason: result.reason,
        date: result.payload?.date,
        sourceStatus: result.payload?.status,
        issuedAt: result.payload?.issuedAt,
      },
      { headers: { 'Cache-Control': 'private, no-store' } },
    );
  } catch {
    return Response.json(
      { error: 'Evening GFS issuance failed' },
      { status: 503 },
    );
  }
}
