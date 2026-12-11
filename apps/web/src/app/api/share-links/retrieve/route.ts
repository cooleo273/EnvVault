import { shareTokenInputSchema } from '@envvault/shared';
import { isApiError, withApi } from '@/lib/api/server-api';

/**
 * Opens a share link that asks for a signed in member. The browser cannot
 * call the API for this itself because access tokens stay on the server, so
 * this relays one call with the visitor's session. The token arrives in the
 * body, the value leaves in a response that is never cached, and neither is
 * logged or stored here.
 */
const NO_STORE = { 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer' };

function answer(status: number, body: unknown): Response {
  return Response.json(body, { status, headers: NO_STORE });
}

export async function POST(request: Request): Promise<Response> {
  // A session cookie rides along on cross site requests; only this app's own pages may use it here.
  const site = request.headers.get('sec-fetch-site');
  if (site !== null && site !== 'same-origin') return answer(403, { code: 'FORBIDDEN' });
  if (!request.headers.get('content-type')?.startsWith('application/json')) {
    return answer(415, { code: 'UNSUPPORTED_MEDIA_TYPE' });
  }
  const parsed = shareTokenInputSchema.safeParse(await request.json().catch(() => null));
  if (!parsed.success) return answer(404, { code: 'SHARE_NOT_AVAILABLE' });
  try {
    const share = await withApi((api) =>
      api.retrieveShareLink(parsed.data.token, { authenticated: true }),
    );
    return answer(200, share);
  } catch (error) {
    if (isApiError(error)) return answer(error.statusCode, { code: error.code });
    return answer(502, { code: 'UPSTREAM_UNAVAILABLE' });
  }
}
