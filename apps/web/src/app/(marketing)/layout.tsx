import { SiteFooter } from '@/components/site-footer';
import { SiteHeader } from '@/components/site-header';
import { getSessionUser } from '@/lib/auth/session';

export default async function MarketingLayout({
  children,
}: Readonly<{ children: React.ReactNode }>) {
  const signedIn = (await getSessionUser()) !== null;
  return (
    <div className="flex min-h-dvh flex-col">
      <SiteHeader signedIn={signedIn} />
      <main id="main-content" tabIndex={-1} className="flex-1 focus:outline-none">
        {children}
      </main>
      <SiteFooter signedIn={signedIn} />
    </div>
  );
}
