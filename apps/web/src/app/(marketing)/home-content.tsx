import {
  ArrowRight,
  Check,
  CheckCheck,
  FileClock,
  GitCompareArrows,
  KeySquare,
  Layers,
  LockKeyhole,
  type LucideIcon,
  RefreshCw,
  ShieldCheck,
  Terminal,
  Users,
} from 'lucide-react';
import Link from 'next/link';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';

const FACTS = [
  { value: 'AES-256-GCM', label: 'One data key per secret version' },
  { value: '0', label: 'Plaintext values stored or logged' },
  { value: '30 s', label: 'A revealed value hides itself' },
  { value: 'WCAG 2.1 AA', label: 'Checked on every page, both themes' },
];

const WORKS_WITH = ['GitHub Actions', 'Vercel', 'Docker', 'Node.js', 'Python', 'OpenBao', 'Vault'];

interface Feature {
  icon: LucideIcon;
  title: string;
  description: string;
  /** Wide cards take two columns on large screens. */
  wide?: boolean;
}

const FEATURES: Feature[] = [
  {
    icon: Layers,
    title: 'Workspaces, projects and environments',
    description:
      'One place for every variable, organised the way your team already works. Add as many environments as you need and protect the ones that matter.',
    wide: true,
  },
  {
    icon: LockKeyhole,
    title: 'Envelope encryption',
    description:
      'Every value gets its own data key, wrapped by a platform key kept outside the database. Rotating that key never rewrites a stored value.',
  },
  {
    icon: CheckCheck,
    title: 'Approvals for risky changes',
    description:
      'Protected environments take change requests. The person who asks is never the person who approves.',
  },
  {
    icon: RefreshCw,
    title: 'Rotation and expiry',
    description:
      'Track when credentials expire, rotate them on a schedule, and keep the old one alive until the new one is proven.',
  },
  {
    icon: GitCompareArrows,
    title: 'Compare and catch drift',
    description:
      'Diff two environments side by side, and see when a deployed target no longer matches its source.',
  },
  {
    icon: FileClock,
    title: 'History and audit trail',
    description:
      'Every version of every variable, with rollback. A sealed audit log records who did what, and never a value.',
    wide: true,
  },
  {
    icon: Users,
    title: 'Access by role',
    description:
      'Permissions per workspace, project and environment. Temporary access expires on its own.',
  },
];

const KEY_CHAIN = [
  {
    name: 'Platform key',
    where: 'A key file on the API host',
    note: 'Never stored in the database',
  },
  { name: 'Data key', where: 'Wrapped by the platform key', note: 'One per secret version' },
  { name: 'Secret value', where: 'AES-256-GCM ciphertext', note: 'Bound to its exact location' },
];

const SECURITY_PRINCIPLES = [
  'Values are encrypted before they are stored. Plaintext is never persisted.',
  'If the platform key cannot be loaded, reveals fail. There is no fallback key.',
  'Values, credentials and request bodies are never written to logs.',
  'The browser is untrusted. Every permission is decided by the API.',
  'Sensitive actions ask for your password again before they run.',
];

const EXAMPLE_VARIABLES = [
  { key: 'DATABASE_URL', type: 'Secret', masked: true, age: '2 d' },
  { key: 'STRIPE_SECRET_KEY', type: 'Secret', masked: true, age: '5 d' },
  { key: 'LOG_LEVEL', type: 'String', value: 'info', age: '3 w' },
  { key: 'FEATURE_NEW_CHECKOUT', type: 'Boolean', value: 'true', age: '1 h' },
  { key: 'SENTRY_DSN', type: 'Secret', masked: true, age: '2 mo' },
];

const CLI_LINES = [
  { prompt: true, text: 'envvault login' },
  { prompt: false, text: 'Approve this terminal in your browser. Signed in.' },
  { prompt: true, text: 'envvault link' },
  { prompt: false, text: 'Linked to checkout-api / production' },
  { prompt: true, text: 'envvault run -- npm start' },
  { prompt: false, text: 'Loaded 12 variables. Nothing written to disk.' },
];

function SectionHeading({
  id,
  eyebrow,
  title,
  description,
}: {
  id: string;
  eyebrow: string;
  title: string;
  description: string;
}) {
  return (
    <div className="mb-12 flex max-w-2xl flex-col gap-3">
      <p className="font-mono text-xs tracking-widest text-brand uppercase">{eyebrow}</p>
      <h2 id={id} className="text-3xl font-semibold tracking-tight text-balance sm:text-4xl">
        {title}
      </h2>
      <p className="text-lg text-pretty text-muted-foreground">{description}</p>
    </div>
  );
}

/** A drawing of the variables page. Every value in it is invented and none is a real secret. */
function ProductPreview() {
  return (
    <figure className="card-lit relative overflow-hidden rounded-xl border border-border-strong bg-surface shadow-overlay">
      <div className="flex items-center gap-3 border-b px-4 py-3">
        <span aria-hidden="true" className="flex gap-1.5">
          <span className="size-2.5 rounded-full bg-border-strong" />
          <span className="size-2.5 rounded-full bg-border-strong" />
          <span className="size-2.5 rounded-full bg-border-strong" />
        </span>
        <div className="flex min-w-0 items-center gap-2 font-mono text-xs sm:text-sm">
          <KeySquare aria-hidden="true" className="size-4 shrink-0 text-brand" />
          <span className="truncate">checkout-api</span>
          <span className="text-muted-foreground">/</span>
          <span className="truncate">production</span>
        </div>
        <span className="ml-auto inline-flex items-center gap-1.5 rounded-sm border border-protected-border bg-protected-subtle px-1.5 py-px text-2xs font-medium text-protected">
          <LockKeyhole aria-hidden="true" className="size-3" />
          Protected
        </span>
      </div>
      <dl className="divide-y font-mono text-xs sm:text-sm">
        {EXAMPLE_VARIABLES.map((variable) => (
          <div key={variable.key} className="flex items-center gap-3 px-4 py-3">
            <dt className="min-w-0 flex-1 truncate">{variable.key}</dt>
            <dd className="hidden w-16 shrink-0 text-2xs tracking-wide text-muted-foreground uppercase sm:block">
              {variable.type}
            </dd>
            <dd className="w-28 shrink-0 truncate text-right text-muted-foreground sm:w-36">
              {variable.masked ? (
                <span aria-label="Hidden secret value">••••••••••••</span>
              ) : (
                variable.value
              )}
            </dd>
            <dd className="hidden w-12 shrink-0 text-right text-2xs text-muted-foreground sm:block">
              {variable.age}
            </dd>
          </div>
        ))}
      </dl>
      <figcaption className="border-t bg-surface-muted px-4 py-2.5 text-xs text-muted-foreground">
        An illustration with invented names. Values stay hidden until you reveal them.
      </figcaption>
    </figure>
  );
}

function TerminalPreview() {
  return (
    <figure className="overflow-hidden rounded-xl border border-border-strong bg-surface-muted shadow-overlay">
      <div className="flex items-center gap-2 border-b px-4 py-2.5 font-mono text-xs text-muted-foreground">
        <Terminal aria-hidden="true" className="size-3.5" />
        terminal
      </div>
      <pre className="overflow-x-auto p-4 font-mono text-xs leading-6 sm:text-sm">
        <code>
          {CLI_LINES.map((line) => (
            <span
              key={line.text}
              className={cn('block', line.prompt ? 'text-foreground' : 'text-muted-foreground')}
            >
              {line.prompt ? (
                <span aria-hidden="true" className="mr-2 text-brand select-none">
                  $
                </span>
              ) : null}
              {line.text}
            </span>
          ))}
        </code>
      </pre>
      <figcaption className="sr-only">
        Signing in, linking a directory and running a command with the EnvVault command line.
      </figcaption>
    </figure>
  );
}

/** The two ways in: the app for someone signed in, sign up and sign in for a visitor. */
function EntryActions({ signedIn }: { signedIn: boolean }) {
  if (signedIn) {
    return (
      <Button asChild size="lg">
        <Link href="/dashboard">
          Open dashboard
          <ArrowRight aria-hidden="true" />
        </Link>
      </Button>
    );
  }
  return (
    <>
      <Button asChild size="lg">
        <Link href="/signup">
          Get started
          <ArrowRight aria-hidden="true" />
        </Link>
      </Button>
      <Button asChild size="lg" variant="outline">
        <Link href="/login">Sign in</Link>
      </Button>
    </>
  );
}

export function HomeContent({ signedIn = false }: { signedIn?: boolean }) {
  return (
    <>
      <section aria-labelledby="hero-heading" className="relative overflow-hidden border-b">
        <div aria-hidden="true" className="hero-grid pointer-events-none absolute inset-0" />
        <div aria-hidden="true" className="hero-glow pointer-events-none absolute inset-0" />
        <div className="relative mx-auto flex w-full max-w-6xl flex-col items-center gap-8 px-4 pt-20 pb-16 text-center sm:px-6 lg:pt-28">
          <p className="inline-flex animate-rise items-center gap-2 rounded-full border border-border-strong bg-surface/70 px-3 py-1 font-mono text-xs text-muted-foreground backdrop-blur">
            <span
              aria-hidden="true"
              className="size-1.5 animate-pulse-soft rounded-full bg-success"
            />
            Envelope encryption, one key per value
          </p>
          <h1
            id="hero-heading"
            className="text-gradient max-w-4xl animate-rise pb-1 text-4xl font-semibold tracking-tight text-balance sm:text-6xl lg:text-7xl"
          >
            Every secret. Every environment. One source of truth.
          </h1>
          <p className="max-w-2xl animate-rise text-lg text-pretty text-muted-foreground sm:text-xl">
            EnvVault keeps environment variables and secrets for your projects and teams encrypted,
            versioned, approved and audited, from your laptop to production.
          </p>
          <div className="flex animate-rise flex-wrap justify-center gap-3">
            <EntryActions signedIn={signedIn} />
            <Button asChild size="lg" variant="ghost">
              <a href="#security">How it is secured</a>
            </Button>
          </div>
          <p className="max-w-xl animate-rise text-sm text-pretty text-muted-foreground">
            Free public beta with no uptime guarantee. Keep a copy of anything you could not afford
            to lose.
          </p>
        </div>
        <div className="relative mx-auto w-full max-w-5xl animate-rise px-4 pb-20 text-left sm:px-6">
          <ProductPreview />
        </div>
      </section>

      <section aria-label="Facts" className="border-b bg-surface-muted">
        <dl className="mx-auto grid w-full max-w-6xl grid-cols-2 gap-px px-4 sm:px-6 lg:grid-cols-4">
          {FACTS.map((fact) => (
            <div key={fact.label} className="flex flex-col gap-1 py-8 pr-4">
              <dt className="order-2 text-sm text-muted-foreground">{fact.label}</dt>
              <dd className="font-mono text-xl font-semibold tracking-tight sm:text-2xl">
                {fact.value}
              </dd>
            </div>
          ))}
        </dl>
      </section>

      <section
        id="capabilities"
        aria-labelledby="capabilities-heading"
        className="mx-auto w-full max-w-6xl scroll-mt-20 px-4 py-24 sm:px-6"
      >
        <SectionHeading
          id="capabilities-heading"
          eyebrow="Capabilities"
          title="Everything configuration needs, in one place"
          description="From the first variable to rotation and approvals, without spreadsheets, chat messages or files passed around."
        />
        <ul className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
          {FEATURES.map(({ icon: Icon, title, description, wide }) => (
            <li key={title} className={cn(wide && 'lg:col-span-2')}>
              <article className="card-lit group flex h-full flex-col gap-4 rounded-xl border bg-surface p-6 transition-colors hover:border-border-strong">
                <span className="grid size-10 place-items-center rounded-lg border border-border-strong bg-accent text-brand transition-transform group-hover:-translate-y-0.5">
                  <Icon aria-hidden="true" className="size-5" />
                </span>
                <div className="flex flex-col gap-2">
                  <h3 className="text-base font-semibold">{title}</h3>
                  <p className="text-sm text-pretty text-muted-foreground">{description}</p>
                </div>
              </article>
            </li>
          ))}
        </ul>
      </section>

      <section
        id="security"
        aria-labelledby="security-heading"
        className="relative scroll-mt-20 overflow-hidden border-y bg-surface-muted"
      >
        <div className="mx-auto w-full max-w-6xl px-4 py-24 sm:px-6">
          <SectionHeading
            id="security-heading"
            eyebrow="Security"
            title="Security by design"
            description="Four layers of keys stand between a stored value and anyone reading the database."
          />
          <div className="grid gap-10 lg:grid-cols-2">
            <ol aria-label="Key hierarchy" className="flex flex-col">
              {KEY_CHAIN.map((key, index) => (
                <li key={key.name} className="relative flex gap-4 pb-6 last:pb-0">
                  {index < KEY_CHAIN.length - 1 ? (
                    <span
                      aria-hidden="true"
                      className="absolute top-10 bottom-0 left-5 w-px bg-border-strong"
                    />
                  ) : null}
                  <span className="relative grid size-10 shrink-0 place-items-center rounded-lg border border-border-strong bg-surface font-mono text-sm text-brand">
                    {String(index + 1).padStart(2, '0')}
                  </span>
                  <div className="card-lit flex-1 rounded-lg border bg-surface px-4 py-3">
                    <p className="font-semibold">{key.name}</p>
                    <p className="font-mono text-xs text-muted-foreground">{key.where}</p>
                    <p className="mt-1 text-sm text-muted-foreground">{key.note}</p>
                  </div>
                </li>
              ))}
            </ol>
            <div className="flex flex-col gap-6">
              <ul className="flex flex-col gap-3">
                {SECURITY_PRINCIPLES.map((principle) => (
                  <li key={principle} className="flex gap-3">
                    <span className="mt-0.5 grid size-5 shrink-0 place-items-center rounded-full border border-success-border bg-success-subtle text-success">
                      <Check aria-hidden="true" className="size-3" />
                    </span>
                    <span className="text-pretty">{principle}</span>
                  </li>
                ))}
              </ul>
              <div className="flex items-start gap-3 rounded-lg border bg-surface p-4">
                <ShieldCheck aria-hidden="true" className="mt-0.5 size-5 shrink-0 text-brand" />
                <p className="text-sm text-pretty text-muted-foreground">
                  Not switched on in this beta: a separate key for each workspace, and bringing your
                  own key from a Vault or OpenBao you run. Both are built and tested. Today the
                  operator of this service holds the platform key.
                </p>
              </div>
            </div>
          </div>
        </div>
      </section>

      <section
        id="developers"
        aria-labelledby="developers-heading"
        className="mx-auto w-full max-w-6xl scroll-mt-20 px-4 py-24 sm:px-6"
      >
        <div className="grid gap-10 lg:grid-cols-2 lg:items-center">
          <div>
            <SectionHeading
              id="developers-heading"
              eyebrow="Developers"
              title="Fits the way you already ship"
              description="Run any command with its configuration loaded into the process. No file with secrets is left on the machine."
            />
            <ul aria-label="Works with" className="flex flex-wrap gap-2">
              {WORKS_WITH.map((name) => (
                <li
                  key={name}
                  className="rounded-md border bg-surface px-2.5 py-1 font-mono text-xs text-muted-foreground"
                >
                  {name}
                </li>
              ))}
            </ul>
            <div className="mt-8 flex flex-wrap gap-3">
              <Button asChild variant="outline">
                <Link href="/developers/api">
                  Read the API reference
                  <ArrowRight aria-hidden="true" />
                </Link>
              </Button>
            </div>
          </div>
          <TerminalPreview />
        </div>
      </section>

      <section aria-labelledby="start-heading" className="relative overflow-hidden border-t">
        <div aria-hidden="true" className="hero-glow pointer-events-none absolute inset-0" />
        <div className="relative mx-auto flex w-full max-w-3xl flex-col items-center gap-6 px-4 py-24 text-center sm:px-6">
          <h2
            id="start-heading"
            className="text-3xl font-semibold tracking-tight text-balance sm:text-4xl"
          >
            Stop passing secrets around
          </h2>
          <p className="text-lg text-pretty text-muted-foreground">
            {signedIn
              ? 'Your workspaces are one click away.'
              : 'Create a workspace, add a project and store the first variable in a few minutes.'}
          </p>
          <Button asChild size="lg">
            <Link href={signedIn ? '/dashboard' : '/signup'}>
              {signedIn ? 'Open dashboard' : 'Create your workspace'}
              <ArrowRight aria-hidden="true" />
            </Link>
          </Button>
        </div>
      </section>
    </>
  );
}
