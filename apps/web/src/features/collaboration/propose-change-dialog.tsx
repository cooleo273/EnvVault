'use client';

import Link from 'next/link';
import { useEffect, useId, useState } from 'react';
import { ResponsiveModal } from '@/components/feedback/responsive-modal';
import { FormField } from '@/components/forms/form-field';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { createChangeRequestAction, reviewerOptionsAction } from './actions';
import { changeRequestHref } from './format';
import type { ChangeProposal } from './proposal';
import { type PersonOption, ReviewerPicker } from './reviewer-picker';

/**
 * Turns one variable change into a change request. A proposed value stays in
 * the caller's proposal object and this component's props only; it is sent
 * once and never shown, stored in the browser or echoed back by the API.
 */
export function ProposeChangeDialog({
  workspaceId,
  projectId,
  environmentId,
  proposal,
  open,
  onOpenChange,
}: {
  workspaceId: string;
  projectId: string;
  environmentId: string;
  proposal: ChangeProposal;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const formId = useId();
  const [title, setTitle] = useState(proposal.title);
  const [description, setDescription] = useState('');
  const [reviewers, setReviewers] = useState<string[]>([]);
  const [options, setOptions] = useState<PersonOption[] | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [formError, setFormError] = useState<string | undefined>();
  const [pending, setPending] = useState(false);
  const [createdId, setCreatedId] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    void reviewerOptionsAction(workspaceId, projectId, environmentId, 'SECRET_CHANGE').then(
      (result) => {
        if (!cancelled) setOptions(result.ok ? result.data.items : []);
      },
    );
    return () => {
      cancelled = true;
    };
  }, [workspaceId, projectId, environmentId]);

  function close(next: boolean) {
    if (pending) return;
    onOpenChange(next);
  }

  async function submit(event: React.SyntheticEvent<HTMLFormElement>) {
    event.preventDefault();
    setFormError(undefined);
    setErrors({});
    setPending(true);
    try {
      const result = await createChangeRequestAction(workspaceId, projectId, environmentId, {
        kind: 'SECRET_CHANGE',
        title,
        ...(description.trim() ? { description } : {}),
        reviewerIds: reviewers,
        items: [proposal.item],
      });
      if (result.ok) {
        setCreatedId(result.data.id);
        return;
      }
      const { title: titleError, description: descriptionError } = result.fieldErrors ?? {};
      setErrors({
        ...(titleError ? { title: titleError } : {}),
        ...(descriptionError ? { description: descriptionError } : {}),
      });
      if (!titleError && !descriptionError) setFormError(result.message);
    } finally {
      setPending(false);
    }
  }

  if (createdId) {
    return (
      <ResponsiveModal
        open={open}
        onOpenChange={close}
        title="Change request created"
        description="Nothing has changed in the environment yet. The change is applied after it is approved."
        footer={
          <>
            <Button
              variant="outline"
              onClick={() => {
                close(false);
              }}
            >
              Close
            </Button>
            <Button asChild>
              <Link href={changeRequestHref(workspaceId, projectId, createdId)}>View request</Link>
            </Button>
          </>
        }
      >
        <p role="status" className="text-sm">
          {proposal.summary} is waiting for review.
        </p>
      </ResponsiveModal>
    );
  }

  return (
    <ResponsiveModal
      open={open}
      onOpenChange={close}
      title="Propose change"
      description="This environment asks for reviewers, so the change is sent as a change request and applied after approval."
      className="sm:max-w-xl"
      footer={
        <>
          <Button
            type="button"
            variant="outline"
            disabled={pending}
            onClick={() => {
              close(false);
            }}
          >
            Cancel
          </Button>
          <Button type="submit" form={formId} disabled={pending} aria-busy={pending}>
            {pending ? 'Sending…' : 'Create change request'}
          </Button>
        </>
      }
    >
      <form id={formId} className="flex flex-col gap-4" noValidate onSubmit={(e) => void submit(e)}>
        {formError ? (
          <p role="alert" className="text-sm text-danger">
            {formError}
          </p>
        ) : null}
        <p className="rounded-md border bg-surface-muted px-3 py-2 text-sm">
          <span className="text-muted-foreground">Proposed change: </span>
          <span className="font-medium">{proposal.summary}</span>
        </p>
        <FormField label="Title" required error={errors.title}>
          {(control) => (
            <Input
              {...control}
              value={title}
              maxLength={200}
              autoComplete="off"
              onChange={(e) => {
                setTitle(e.target.value);
              }}
            />
          )}
        </FormField>
        <FormField
          label="Description"
          error={errors.description}
          description="Say why the change is needed. Never paste secret values here."
        >
          {(control) => (
            <Textarea
              {...control}
              rows={3}
              value={description}
              onChange={(e) => {
                setDescription(e.target.value);
              }}
            />
          )}
        </FormField>
        <ReviewerPicker
          options={options}
          selected={reviewers}
          onChange={setReviewers}
          disabled={pending}
        />
      </form>
    </ResponsiveModal>
  );
}
