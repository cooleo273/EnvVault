import type * as React from 'react';
import { cn } from '@/lib/utils';

function Textarea({ className, ...props }: React.ComponentProps<'textarea'>) {
  return (
    <textarea
      data-slot="textarea"
      className={cn(
        'focus-ring flex min-h-20 w-full min-w-0 rounded-md border border-input bg-surface px-3 py-2 text-sm transition-[border-color,box-shadow] hover:border-foreground/50',
        'placeholder:text-muted-foreground disabled:cursor-not-allowed disabled:opacity-50',
        'read-only:bg-surface-muted aria-invalid:border-danger',
        className,
      )}
      {...props}
    />
  );
}

/** Native select styled like Input (accessible and works without JavaScript). */
function NativeSelect({ className, ...props }: React.ComponentProps<'select'>) {
  return (
    <select
      data-slot="select"
      className={cn(
        'select-chevron focus-ring flex h-control w-full min-w-0 shrink-0 cursor-pointer rounded-md border border-input bg-surface pl-3 text-sm transition-[border-color,box-shadow] hover:border-foreground/50',
        'disabled:cursor-not-allowed disabled:opacity-50 aria-invalid:border-danger',
        className,
      )}
      {...props}
    />
  );
}

export { NativeSelect, Textarea };
