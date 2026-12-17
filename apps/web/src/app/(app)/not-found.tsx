import type { Metadata } from 'next';
import Link from 'next/link';
import { Button } from '@/components/ui/button';

export const metadata: Metadata = { title: 'Page not found' };

/**
 * Shown inside the shell, for example for a deleted project or a workspace the
 * reader is not a member of. The root not-found page brings its own header and
 * main landmark, which the shell already has.
 */
export default function AppNotFound() {
  return (
    <section className="flex flex-col items-start gap-4 py-16">
      <p className="font-mono text-sm text-brand">404</p>
      <h1 className="text-2xl font-semibold tracking-tight">Page not found</h1>
      <p className="max-w-md text-pretty text-muted-foreground">
        It may have been deleted or moved, or you may not have access to it.
      </p>
      <Button asChild variant="outline">
        <Link href="/dashboard">Back to overview</Link>
      </Button>
    </section>
  );
}
