import type { Metadata } from 'next';
import { AuthPageHeader } from '@/features/auth/page-shell';
import { ShareLink } from '@/features/collaboration/share-link';
import { getSessionUser } from '@/lib/auth/session';
import { serverEnv } from '@/server-env';

export const metadata: Metadata = {
  title: 'Shared value',
  robots: { index: false, follow: false },
  // The token never enters a URL a server sees; this keeps even the page address out of Referer.
  referrer: 'no-referrer',
};

// Whether the visitor is signed in differs per request.
export const dynamic = 'force-dynamic';

/**
 * Public: works signed out. The server renders only the frame; the token is
 * read from the URL fragment in the browser and the value never passes
 * through this render.
 */
export default async function SharePage() {
  const user = await getSessionUser();
  return (
    <>
      <AuthPageHeader
        title="Shared value"
        description="Someone shared a single value with you through EnvVault."
      />
      <ShareLink apiUrl={serverEnv().NEXT_PUBLIC_API_URL} signedIn={user !== null} />
    </>
  );
}
