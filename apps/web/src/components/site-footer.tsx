import Link from 'next/link';
import { Logo } from '@/components/brand/logo';

interface FooterLink {
  href: string;
  label: string;
}

const PRODUCT: FooterLink[] = [
  { href: '/#capabilities', label: 'Capabilities' },
  { href: '/#security', label: 'Security' },
  { href: '/#developers', label: 'Developers' },
];
const BUILD: FooterLink[] = [{ href: '/developers/api', label: 'API reference' }];
const VISITOR: FooterLink[] = [
  { href: '/signup', label: 'Get started' },
  { href: '/login', label: 'Sign in' },
];
const MEMBER: FooterLink[] = [
  { href: '/dashboard', label: 'Dashboard' },
  { href: '/workspaces', label: 'Workspaces' },
];

/** What a stored value passes through, written the way a shell pipeline reads. */
const PIPELINE = ['value', 'data key', 'platform key'];

function Column({ title, links }: { title: string; links: FooterLink[] }) {
  return (
    <nav aria-label={title} className="flex flex-col gap-3">
      <h2 className="font-mono text-2xs tracking-widest text-muted-foreground uppercase">
        {title}
      </h2>
      <ul className="flex flex-col gap-2 text-sm">
        {links.map((link) => (
          <li key={link.href}>
            <Link
              href={link.href}
              className="focus-ring rounded-sm text-foreground/80 transition-colors hover:text-brand"
            >
              {link.label}
            </Link>
          </li>
        ))}
      </ul>
    </nav>
  );
}

export function SiteFooter({ signedIn = false }: { signedIn?: boolean }) {
  return (
    <footer className="relative overflow-hidden border-t bg-surface-muted">
      <div className="border-b">
        <p className="mx-auto flex w-full max-w-6xl flex-wrap items-center gap-x-2 gap-y-1 px-4 py-3 font-mono text-xs text-muted-foreground sm:px-6">
          <span aria-hidden="true" className="text-brand select-none">
            $
          </span>
          {PIPELINE.map((step, index) => (
            <span key={step} className="flex items-center gap-2">
              {index > 0 ? (
                <span aria-hidden="true" className="text-border-strong">
                  |
                </span>
              ) : null}
              <span className={index === 0 ? 'text-foreground' : undefined}>{step}</span>
            </span>
          ))}
          <span className="sr-only">Each one is wrapped by the next.</span>
          <span
            aria-hidden="true"
            className="ml-1 inline-block h-3.5 w-1.5 animate-pulse-soft bg-brand"
          />
        </p>
      </div>

      <div className="mx-auto grid w-full max-w-6xl gap-10 px-4 py-12 sm:px-6 md:grid-cols-[1.4fr_1fr_1fr_1fr]">
        <div className="flex flex-col gap-4">
          <Logo />
          <p className="max-w-xs text-sm text-pretty text-muted-foreground">
            Secrets and configuration for every project, environment and team. Encrypted, versioned,
            approved and audited.
          </p>
        </div>
        <Column title="Product" links={PRODUCT} />
        <Column title="Build" links={BUILD} />
        <Column title="Account" links={signedIn ? MEMBER : VISITOR} />
      </div>

      <div className="mx-auto flex w-full max-w-6xl flex-col gap-2 px-4 pb-6 font-mono text-xs text-muted-foreground sm:flex-row sm:items-center sm:justify-between sm:px-6">
        <p className="flex flex-wrap items-center gap-x-4 gap-y-1">
          <span>EnvVault: secrets and configuration management.</span>
          <Link href="/privacy" className="focus-ring rounded-sm hover:text-brand">
            Privacy
          </Link>
          <Link href="/terms" className="focus-ring rounded-sm hover:text-brand">
            Terms
          </Link>
          <Link href="/contact" className="focus-ring rounded-sm hover:text-brand">
            Contact
          </Link>
        </p>
        <p className="flex items-center gap-2">
          <span aria-hidden="true" className="size-1.5 rounded-full bg-warning" />
          Early development preview. Not yet ready for production secrets.
        </p>
      </div>

      <p
        aria-hidden="true"
        className="footer-wordmark pointer-events-none -mb-[0.22em] text-center font-mono text-[19vw] leading-none font-semibold tracking-tighter select-none lg:text-[13rem]"
      >
        envvault
      </p>
    </footer>
  );
}
