import type { EnvironmentKind, VisualColor, VisualIcon } from '@envvault/shared';
import {
  Box,
  Cloud,
  Code,
  Cpu,
  Database,
  Eye,
  FlaskConical,
  Folder,
  GitBranch,
  Globe,
  Layers,
  Lock,
  type LucideIcon,
  Package,
  Presentation,
  Rocket,
  Server,
  Shield,
  ShieldCheck,
  Smartphone,
  Terminal,
  Wrench,
} from 'lucide-react';
import { cn } from '@/lib/utils';

export const ICONS: Record<VisualIcon, LucideIcon> = {
  folder: Folder,
  box: Box,
  globe: Globe,
  server: Server,
  database: Database,
  smartphone: Smartphone,
  cloud: Cloud,
  code: Code,
  terminal: Terminal,
  cpu: Cpu,
  rocket: Rocket,
  layers: Layers,
  shield: Shield,
  lock: Lock,
  'flask-conical': FlaskConical,
  eye: Eye,
  presentation: Presentation,
  'git-branch': GitBranch,
  package: Package,
  wrench: Wrench,
};

/**
 * Static class strings per swatch (Tailwind needs literal class names). The colors
 * are the `--swatch-*` tokens in globals.css.
 */
export const COLOR_CLASSES: Record<VisualColor, { swatch: string; soft: string; dot: string }> = {
  slate: {
    swatch: 'bg-swatch-slate',
    soft: 'bg-swatch-slate/12 text-swatch-slate-text',
    dot: 'bg-swatch-slate',
  },
  red: {
    swatch: 'bg-swatch-red',
    soft: 'bg-swatch-red/12 text-swatch-red-text',
    dot: 'bg-swatch-red',
  },
  orange: {
    swatch: 'bg-swatch-orange',
    soft: 'bg-swatch-orange/12 text-swatch-orange-text',
    dot: 'bg-swatch-orange',
  },
  amber: {
    swatch: 'bg-swatch-amber',
    soft: 'bg-swatch-amber/12 text-swatch-amber-text',
    dot: 'bg-swatch-amber',
  },
  green: {
    swatch: 'bg-swatch-green',
    soft: 'bg-swatch-green/12 text-swatch-green-text',
    dot: 'bg-swatch-green',
  },
  emerald: {
    swatch: 'bg-swatch-emerald',
    soft: 'bg-swatch-emerald/12 text-swatch-emerald-text',
    dot: 'bg-swatch-emerald',
  },
  teal: {
    swatch: 'bg-swatch-teal',
    soft: 'bg-swatch-teal/12 text-swatch-teal-text',
    dot: 'bg-swatch-teal',
  },
  cyan: {
    swatch: 'bg-swatch-cyan',
    soft: 'bg-swatch-cyan/12 text-swatch-cyan-text',
    dot: 'bg-swatch-cyan',
  },
  sky: {
    swatch: 'bg-swatch-sky',
    soft: 'bg-swatch-sky/12 text-swatch-sky-text',
    dot: 'bg-swatch-sky',
  },
  blue: {
    swatch: 'bg-swatch-blue',
    soft: 'bg-swatch-blue/12 text-swatch-blue-text',
    dot: 'bg-swatch-blue',
  },
  indigo: {
    swatch: 'bg-swatch-indigo',
    soft: 'bg-swatch-indigo/12 text-swatch-indigo-text',
    dot: 'bg-swatch-indigo',
  },
  violet: {
    swatch: 'bg-swatch-violet',
    soft: 'bg-swatch-violet/12 text-swatch-violet-text',
    dot: 'bg-swatch-violet',
  },
  purple: {
    swatch: 'bg-swatch-purple',
    soft: 'bg-swatch-purple/12 text-swatch-purple-text',
    dot: 'bg-swatch-purple',
  },
  pink: {
    swatch: 'bg-swatch-pink',
    soft: 'bg-swatch-pink/12 text-swatch-pink-text',
    dot: 'bg-swatch-pink',
  },
};

export function colorOf(color: string) {
  // Unknown values (e.g. from older data) fall back to slate.
  return (
    (COLOR_CLASSES as Partial<Record<string, (typeof COLOR_CLASSES)[VisualColor]>>)[color] ??
    COLOR_CLASSES.slate
  );
}

/** Square project identifier: icon on a tinted background. */
export function ProjectAvatar({
  icon,
  color,
  size = 'md',
  className,
}: {
  icon: string;
  color: string;
  size?: 'sm' | 'md' | 'lg';
  className?: string;
}) {
  const Icon = (ICONS[icon as VisualIcon] as LucideIcon | undefined) ?? Folder;
  return (
    <span
      aria-hidden="true"
      className={cn(
        'grid shrink-0 place-items-center rounded-md',
        colorOf(color).soft,
        size === 'sm' && 'size-6 [&_svg]:size-3.5',
        size === 'md' && 'size-8 [&_svg]:size-4',
        size === 'lg' && 'size-10 [&_svg]:size-5',
        className,
      )}
    >
      <Icon />
    </span>
  );
}

const KIND_ICONS: Record<EnvironmentKind, LucideIcon> = {
  DEVELOPMENT: Code,
  TESTING: FlaskConical,
  STAGING: Layers,
  PRODUCTION: Shield,
  OTHER: Box,
};

/** Environment chip: colored dot, name and a lock for protected environments. */
export function EnvironmentChip({
  name,
  color,
  isProtected,
  archived = false,
  className,
}: {
  name: string;
  color: string;
  isProtected: boolean;
  archived?: boolean;
  className?: string;
}) {
  return (
    <span
      className={cn(
        'inline-flex max-w-full items-center gap-1.5 rounded-sm border px-1.5 py-px text-xs font-medium whitespace-nowrap',
        archived && 'opacity-60',
        className,
      )}
    >
      <span
        aria-hidden="true"
        className={cn('size-1.5 shrink-0 rounded-full', colorOf(color).dot)}
      />
      <span className="truncate">{name}</span>
      {isProtected ? (
        <>
          <ShieldCheck aria-hidden="true" className="size-3 shrink-0 text-protected" />
          <span className="sr-only">(protected)</span>
        </>
      ) : null}
    </span>
  );
}

export function EnvironmentIcon({
  icon,
  kind,
  color,
  className,
}: {
  icon: string | null;
  kind: EnvironmentKind;
  color: string;
  className?: string;
}) {
  const Icon =
    (icon ? (ICONS[icon as VisualIcon] as LucideIcon | undefined) : undefined) ?? KIND_ICONS[kind];
  return (
    <span
      aria-hidden="true"
      className={cn(
        'grid size-8 shrink-0 place-items-center rounded-md [&_svg]:size-4',
        colorOf(color).soft,
        className,
      )}
    >
      <Icon />
    </span>
  );
}

export function ColorSwatch({ color, className }: { color: string; className?: string }) {
  return (
    <span
      aria-hidden="true"
      className={cn('size-3 rounded-full', colorOf(color).swatch, className)}
    />
  );
}
