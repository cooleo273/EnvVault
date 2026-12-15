import type { Metadata } from 'next';
import { ContactForm } from '@/features/contact/contact-form';
import { contactSettings } from '@/features/contact/delivery';

export const metadata: Metadata = {
  title: 'Contact',
  description: 'Send a message to the person who runs the EnvVault beta.',
};

// The form appears only once delivery is configured, which is read at request time.
export const dynamic = 'force-dynamic';

export default function ContactPage() {
  const available = contactSettings() !== null;
  return (
    <div className="mx-auto flex w-full max-w-xl flex-col gap-8 px-4 py-12 sm:px-6">
      <header className="flex flex-col gap-3">
        <p className="font-mono text-xs tracking-widest text-brand uppercase">Free public beta</p>
        <h1 className="text-3xl font-semibold tracking-tight sm:text-4xl">Contact</h1>
        <p className="text-sm text-pretty text-muted-foreground">
          Report a problem, ask a question, or ask for your account and its data to be deleted. One
          person reads these, so a reply can take a few days.
        </p>
      </header>
      {available ? (
        <ContactForm />
      ) : (
        <p role="note" className="rounded-md border bg-surface-muted px-3 py-2 text-sm">
          The contact form is not switched on yet. Please check back soon.
        </p>
      )}
    </div>
  );
}
