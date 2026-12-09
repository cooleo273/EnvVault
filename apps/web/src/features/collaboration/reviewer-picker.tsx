'use client';

import { COLLABORATION_LIMITS } from '@envvault/shared';
import { useId } from 'react';
import { personName } from './format';

export interface PersonOption {
  id: string;
  email: string;
  displayName: string | null;
}

/**
 * Checkbox list of people who may review. Null options mean the list is
 * still loading; anyone eligible can review whether or not they are asked.
 */
export function ReviewerPicker({
  options,
  selected,
  onChange,
  disabled = false,
}: {
  options: readonly PersonOption[] | null;
  selected: readonly string[];
  onChange: (ids: string[]) => void;
  disabled?: boolean;
}) {
  const legendId = useId();
  const full = selected.length >= COLLABORATION_LIMITS.maxReviewers;
  return (
    <fieldset className="flex flex-col gap-1.5" aria-describedby={`${legendId}-help`}>
      <legend className="text-sm leading-none font-medium">Reviewers</legend>
      {options === null ? (
        <p role="status" className="text-sm text-muted-foreground">
          Loading reviewers…
        </p>
      ) : options.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          Nobody else can review requests for this environment yet. Ask a project admin to grant
          someone the Approver role.
        </p>
      ) : (
        <ul className="flex max-h-40 flex-col gap-1 overflow-y-auto rounded-md border p-2">
          {options.map((person) => {
            const checked = selected.includes(person.id);
            return (
              <li key={person.id}>
                <label className="flex items-center gap-2 text-sm">
                  <input
                    type="checkbox"
                    className="size-4"
                    checked={checked}
                    disabled={disabled || (!checked && full)}
                    onChange={(event) => {
                      onChange(
                        event.target.checked
                          ? [...selected, person.id]
                          : selected.filter((id) => id !== person.id),
                      );
                    }}
                  />
                  <span className="truncate">{personName(person)}</span>
                  {person.displayName ? (
                    <span className="truncate text-xs text-muted-foreground">{person.email}</span>
                  ) : null}
                </label>
              </li>
            );
          })}
        </ul>
      )}
      <p id={`${legendId}-help`} className="text-sm text-muted-foreground">
        Optional. The people you choose are notified; anyone allowed to review may still decide.
      </p>
    </fieldset>
  );
}
