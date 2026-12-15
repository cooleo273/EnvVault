'use client';

import { useActionState, useState } from 'react';
import { FormField } from '@/components/forms/form-field';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { INITIAL_FORM_STATE } from '@/lib/form-state';
import { cn } from '@/lib/utils';
import { sendContactMessageAction } from './actions';

export function ContactForm() {
  const [state, action, pending] = useActionState(sendContactMessageAction, INITIAL_FORM_STATE);
  // Controlled, because React clears uncontrolled fields after every action
  // and a rejected message should not have to be typed again.
  const [name, setName] = useState('');
  const [email, setEmail] = useState('');
  const [message, setMessage] = useState('');

  if (state.status === 'success') {
    return (
      <p
        role="status"
        className="rounded-md border border-success-border bg-success-subtle px-3 py-2 text-sm text-success"
      >
        {state.message}
      </p>
    );
  }

  return (
    <form action={action} className="flex flex-col gap-4" noValidate>
      {state.message ? (
        <p
          role="alert"
          className={cn(
            'rounded-md border border-danger-border bg-danger-subtle px-3 py-2 text-sm text-danger',
          )}
        >
          {state.message}
        </p>
      ) : null}
      <FormField label="Name" error={state.fieldErrors?.name}>
        {(control) => (
          <Input
            {...control}
            name="name"
            autoComplete="name"
            maxLength={100}
            value={name}
            onChange={(event) => {
              setName(event.target.value);
            }}
          />
        )}
      </FormField>
      <FormField
        label="Email"
        description="Used only to reply to you."
        error={state.fieldErrors?.email}
        required
      >
        {(control) => (
          <Input
            {...control}
            name="email"
            type="email"
            autoComplete="email"
            value={email}
            onChange={(event) => {
              setEmail(event.target.value);
            }}
          />
        )}
      </FormField>
      <FormField
        label="Message"
        description="Never paste a secret value here."
        error={state.fieldErrors?.message}
        required
      >
        {(control) => (
          <Textarea
            {...control}
            name="message"
            rows={6}
            maxLength={4000}
            value={message}
            onChange={(event) => {
              setMessage(event.target.value);
            }}
          />
        )}
      </FormField>
      <div aria-hidden="true" className="hidden">
        <label>
          Website
          <input name="website" type="text" tabIndex={-1} autoComplete="off" />
        </label>
      </div>
      <Button type="submit" className="self-start" disabled={pending} aria-busy={pending}>
        {pending ? 'Sending…' : 'Send message'}
      </Button>
    </form>
  );
}
