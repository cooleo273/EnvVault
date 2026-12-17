import { useId } from 'react';
import { cn } from '@/lib/utils';

const SHIELD =
  'M64 8 L108 21 C110.4 21.7 112 23.9 112 26.4 V60 C112 88.5 93.5 109.5 66.2 120.4 C64.8 121 63.2 121 61.8 120.4 C34.5 109.5 16 88.5 16 60 V26.4 C16 23.9 17.6 21.7 20 21 Z';

/**
 * The horizontal EnvVault logo, inline so its colors follow the theme class.
 * The artwork matches public/brand/envvault-logo-horizontal.svg and its dark
 * variant, cropped to the drawing so the mark lines up with the text around it.
 */
export function Logo({ className }: { className?: string }) {
  const id = useId();
  const fill = `${id}-fill`;
  const rim = `${id}-rim`;
  return (
    <svg
      viewBox="14 0 447 128"
      fill="none"
      role="img"
      aria-label="EnvVault"
      className={cn('h-8 w-auto shrink-0', className)}
    >
      <defs>
        <linearGradient id={fill} x1="20" y1="10" x2="108" y2="120" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="var(--logo-navy-light)" />
          <stop offset="0.55" stopColor="var(--logo-navy)" />
          <stop offset="1" stopColor="var(--logo-teal-deep)" />
        </linearGradient>
        <linearGradient id={rim} x1="16" y1="8" x2="112" y2="8" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="var(--logo-teal)" stopOpacity="0" />
          <stop offset="0.5" stopColor="var(--logo-teal)" />
          <stop offset="1" stopColor="var(--logo-teal)" stopOpacity="0" />
        </linearGradient>
      </defs>
      <path
        d={SHIELD}
        fill={`url(#${fill})`}
        stroke="var(--logo-outline)"
        strokeWidth="2.5"
        strokeLinejoin="round"
      />
      <path
        d="M20 21 L64 8 L108 21"
        stroke={`url(#${rim})`}
        strokeWidth="2.5"
        strokeLinejoin="round"
        opacity="0.9"
      />
      <g stroke="var(--logo-bracket)" strokeWidth="6" strokeLinecap="round" strokeLinejoin="round">
        <path d="M47 40 C41.5 40 39 42.8 39 48 V56.5 C39 60.5 37 63 33 64 C37 65 39 67.5 39 71.5 V80 C39 85.2 41.5 88 47 88" />
        <path d="M81 40 C86.5 40 89 42.8 89 48 V56.5 C89 60.5 91 63 95 64 C91 65 89 67.5 89 71.5 V80 C89 85.2 86.5 88 81 88" />
      </g>
      <path
        d="M64 48 A9 9 0 0 1 69.2 64.4 L71.2 77.4 C71.4 78.8 70.3 80 68.9 80 H59.1 C57.7 80 56.6 78.8 56.8 77.4 L58.8 64.4 A9 9 0 0 1 64 48 Z"
        fill="var(--logo-key)"
      />
      <path
        transform="translate(158 91.36)"
        fill="var(--logo-env)"
        d="M4.6 0H43.01V-8.5H14.4V-23.9H40.86V-32.25H14.4V-46.79H43.01V-55.29H4.6Z M57.48 -22.15C57.48 -28.83 61.16 -31.77 66.06 -31.77C71.07 -31.77 73.96 -28.76 73.96 -23.01V0H83.35V-24.49C83.35 -34.55 77.56 -39.97 69.36 -39.97C63.98 -39.97 60.01 -37.59 57.34 -33.18V-39.19H48.13V0H57.48Z M101.39 0H111.63L126.36 -39.19H116.56L109.51 -18.78C108.51 -15.7 107.58 -12.58 106.66 -9.5C105.69 -12.58 104.73 -15.7 103.72 -18.78L96.56 -39.19H86.65Z"
      />
      <path
        transform="translate(285.94 91.36)"
        fill="var(--logo-vault)"
        d="M20.22 0H32.43L51.8 -55.29H41.3L31.65 -26.24C30.21 -21.56 28.5 -15.92 26.42 -8.91C24.31 -15.92 22.56 -21.56 21.08 -26.24L11.1 -55.29H0.48Z M66.87 0.63C73.26 0.63 76.56 -2.04 78.41 -5.53H78.56V0H87.77V-26.72C87.77 -34.88 81.72 -39.97 71.51 -39.97C61.27 -39.97 54.89 -34.81 54.44 -27.02H63.46C63.72 -30.32 66.76 -32.69 71.33 -32.69C75.82 -32.69 78.49 -30.32 78.49 -26.98V-26.68C78.49 -24.01 76 -23.9 68.73 -23.08C60.64 -22.23 53.33 -20.04 53.33 -11.13C53.33 -3.3 59.08 0.63 66.87 0.63ZM69.17 -6.31C65.09 -6.31 62.46 -8.13 62.46 -11.21C62.46 -14.77 65.87 -16.22 69.88 -16.81C73.74 -17.4 77.37 -18 78.52 -18.74V-14.51C78.52 -9.95 75.3 -6.31 69.17 -6.31Z M108.47 0.78C113.89 0.78 117.86 -1.6 120.53 -6.01V0H129.74V-39.19H120.35V-17.03C120.35 -10.35 116.71 -7.42 111.78 -7.42C106.77 -7.42 103.87 -10.43 103.87 -16.18V-39.19H94.52V-14.7C94.52 -4.64 100.27 0.78 108.47 0.78Z M145.88 -55.29H136.53V0H145.88Z M173.34 -39.19H165.37V-49.88H155.98V-39.19H149.15V-31.65H155.98V-9.87C155.98 -3.15 159.72 0 167.7 0H173.34V-7.53H169.34C166.29 -7.53 165.37 -8.46 165.37 -11.24V-31.65H173.34Z"
      />
    </svg>
  );
}
