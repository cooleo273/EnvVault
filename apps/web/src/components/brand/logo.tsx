import { useId } from 'react';
import { cn } from '@/lib/utils';

/**
 * The EnvVault mark: a vault door seen from the front, with the keyhole as a
 * bracket pair, since what it guards is configuration. Drawn on the brand fill.
 */
export function LogoMark({ className }: { className?: string }) {
  const gradient = useId();
  return (
    <svg
      viewBox="0 0 32 32"
      fill="none"
      aria-hidden="true"
      className={cn('size-7 shrink-0', className)}
    >
      <defs>
        <linearGradient id={gradient} x1="0" y1="0" x2="32" y2="32">
          <stop offset="0" stopColor="var(--brand-solid)" />
          <stop offset="1" stopColor="var(--brand-solid-2)" />
        </linearGradient>
      </defs>
      <rect width="32" height="32" rx="8" fill={`url(#${gradient})`} />
      <rect x="0.5" y="0.5" width="31" height="31" rx="7.5" stroke="white" strokeOpacity="0.18" />
      <g stroke="white" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
        <path d="M12.5 10 8.5 16l4 6" />
        <path d="M19.5 10l4 6-4 6" />
      </g>
      <circle cx="16" cy="16" r="1.9" fill="white" />
    </svg>
  );
}

/** The mark with the name beside it. */
export function Logo({ className }: { className?: string }) {
  return (
    <span className={cn('flex items-center gap-2 font-semibold tracking-tight', className)}>
      <LogoMark />
      EnvVault
    </span>
  );
}
