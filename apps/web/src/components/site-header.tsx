import Link from 'next/link';
import { Logo } from '@/components/brand/logo';
import { Button } from '@/components/ui/button';

const NAV_ITEMS = [
  { href: '/#capabilities', label: 'Capabilities' },
  { href: '/#security', label: 'Security' },
  { href: '/#developers', label: 'Developers' },
  { href: '/developers/api', label: 'API' },
];

export function SiteHeader({ signedIn = false }: { signedIn?: boolean }) {
  return (
    <header className="sticky top-0 z-40 border-b bg-background/75 backdrop-blur-md">
      <a
        href="#main-content"
        className="sr-only rounded-md bg-primary px-4 py-2 text-primary-foreground focus:not-sr-only focus:absolute focus:top-3 focus:left-3 focus:z-50"
      >
        Skip to main content
      </a>
      <div className="mx-auto flex h-14 w-full max-w-6xl items-center justify-between gap-4 px-4 sm:px-6">
        <Link href="/" className="focus-ring rounded-md">
          <Logo />
        </Link>
        <nav aria-label="Primary" className="flex items-center gap-1">
          <ul className="flex items-center gap-1 text-sm">
            {NAV_ITEMS.map((item) => (
              <li key={item.href} className="hidden md:block">
                <a
                  href={item.href}
                  className="focus-ring rounded-md px-3 py-2 text-muted-foreground transition-colors hover:text-foreground"
                >
                  {item.label}
                </a>
              </li>
            ))}
          </ul>
          {signedIn ? (
            <Button asChild size="sm" className="ml-2">
              <Link href="/dashboard">Dashboard</Link>
            </Button>
          ) : (
            <>
              <Button asChild variant="ghost" size="sm" className="ml-2">
                <Link href="/login">Sign in</Link>
              </Button>
              <Button asChild size="sm">
                <Link href="/signup">Get started</Link>
              </Button>
            </>
          )}
        </nav>
      </div>
      <nav aria-label="Sections" className="border-t md:hidden">
        <ul className="mx-auto flex w-full max-w-6xl gap-1 overflow-x-auto px-2 text-sm">
          {NAV_ITEMS.map((item) => (
            <li key={item.href} className="shrink-0">
              <a
                href={item.href}
                className="focus-ring block rounded-md px-3 py-2.5 text-muted-foreground transition-colors hover:text-foreground"
              >
                {item.label}
              </a>
            </li>
          ))}
        </ul>
      </nav>
    </header>
  );
}
