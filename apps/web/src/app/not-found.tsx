import type { Metadata } from 'next';
import Link from 'next/link';
import { ArrowRight } from 'lucide-react';
import { Logo } from '@/components/brand/logo';
import { MissingPath } from '@/components/missing-path';
import { Button } from '@/components/ui/button';

export const metadata: Metadata = { title: 'Page not found' };

export default function NotFound() {
  return (
    <main
      id="main-content"
      className="relative flex min-h-dvh flex-col overflow-hidden bg-background"
    >
      <div aria-hidden="true" className="hero-grid pointer-events-none absolute inset-0" />
      <div aria-hidden="true" className="hero-glow pointer-events-none absolute inset-0" />

      <header className="relative mx-auto flex w-full max-w-6xl px-4 py-5 sm:px-6">
        <Link href="/" aria-label="EnvVault home" className="focus-ring rounded-md">
          <Logo />
        </Link>
      </header>

      <section className="relative mx-auto flex w-full max-w-3xl flex-1 flex-col items-center justify-center gap-8 px-4 pb-24 text-center sm:px-6">
        <p
          aria-hidden="true"
          className="text-gradient animate-rise font-mono text-8xl leading-none font-semibold tracking-tighter sm:text-9xl"
        >
          404
        </p>

        <div className="flex animate-rise flex-col gap-3">
          <h1 className="text-3xl font-semibold tracking-tight text-balance sm:text-4xl">
            Nothing is stored at this address
          </h1>
          <p className="mx-auto max-w-md text-pretty text-muted-foreground">
            The page may have moved, or the link may be mistyped. Your workspaces and everything in
            them are untouched.
          </p>
        </div>

        <div className="card-lit w-full max-w-md animate-rise overflow-hidden rounded-xl border bg-surface/80 text-left backdrop-blur">
          <div className="flex items-center gap-1.5 border-b px-4 py-2.5">
            <span aria-hidden="true" className="size-2.5 rounded-full bg-border-strong" />
            <span aria-hidden="true" className="size-2.5 rounded-full bg-border-strong" />
            <span aria-hidden="true" className="size-2.5 rounded-full bg-border-strong" />
            <span className="ml-2 font-mono text-xs text-muted-foreground">lookup</span>
          </div>
          <div className="flex flex-col gap-2 px-4 py-4 font-mono text-xs sm:text-sm">
            <p className="text-muted-foreground">
              <span aria-hidden="true" className="mr-2 text-brand select-none">
                $
              </span>
              open <MissingPath />
            </p>
            <p className="flex items-center gap-2 text-warning">
              <span aria-hidden="true" className="size-1.5 rounded-full bg-warning" />
              not found
              <span
                aria-hidden="true"
                className="inline-block h-3.5 w-1.5 animate-pulse-soft bg-brand"
              />
            </p>
          </div>
        </div>

        <div className="flex animate-rise flex-wrap justify-center gap-3">
          <Button asChild size="lg">
            <Link href="/">
              Back to home
              <ArrowRight aria-hidden="true" />
            </Link>
          </Button>
          <Button asChild size="lg" variant="outline">
            <Link href="/dashboard">Open dashboard</Link>
          </Button>
        </div>
      </section>
    </main>
  );
}
