import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { VISUAL_COLORS } from '@envvault/shared';
import { describe, expect, it } from 'vitest';
import { THEME_COLORS } from './tokens';

type Rgb = [number, number, number];
type Theme = 'light' | 'dark';

const css = readFileSync(join(import.meta.dirname, '../app/globals.css'), 'utf8');

function declarations(selector: string): Map<string, string> {
  const start = css.indexOf(`\n${selector} {`);
  if (start < 0) throw new Error(`No ${selector} block in globals.css`);
  const block = css.slice(start, css.indexOf('\n}', start)).replace(/\/\*[\s\S]*?\*\//g, '');
  const found = new Map<string, string>();
  for (const [, name = '', value = ''] of block.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)) {
    found.set(name, value.trim());
  }
  return found;
}

const light = declarations(':root');
const tokens: Record<Theme, Map<string, string>> = {
  light,
  dark: new Map([...light, ...declarations('.dark')]),
};

function resolve(theme: Theme, name: string): string {
  let value = tokens[theme].get(`--${name}`);
  for (let depth = 0; value !== undefined && depth < 8; depth += 1) {
    const alias = /^var\((--[\w-]+)\)$/.exec(value);
    if (!alias) return value;
    value = tokens[theme].get(alias[1] ?? '');
  }
  throw new Error(`Token --${name} is not defined for the ${theme} theme`);
}

const encode = (channel: number) => {
  const c = Math.min(1, Math.max(0, channel));
  return c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055;
};
const decode = (channel: number) =>
  channel <= 0.04045 ? channel / 12.92 : ((channel + 0.055) / 1.055) ** 2.4;

/** Gamma encoded sRGB, clipped to the gamut the way a browser paints it. */
function rgb(theme: Theme, name: string): Rgb {
  const value = resolve(theme, name);
  const match = /^oklch\(([\d.]+) ([\d.]+) ([\d.]+)\)$/.exec(value);
  if (!match) throw new Error(`Token --${name} is not a plain oklch() color: ${value}`);
  const [lightness, chroma, hue] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const a = chroma * Math.cos((hue * Math.PI) / 180);
  const b = chroma * Math.sin((hue * Math.PI) / 180);
  const l = (lightness + 0.3963377774 * a + 0.2158037573 * b) ** 3;
  const m = (lightness - 0.1055613458 * a - 0.0638541728 * b) ** 3;
  const s = (lightness - 0.0894841775 * a - 1.291485548 * b) ** 3;
  return [
    encode(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s),
    encode(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s),
    encode(-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s),
  ];
}

function over(top: Rgb, alpha: number, base: Rgb): Rgb {
  return top.map((channel, i) => channel * alpha + (base[i] ?? 0) * (1 - alpha)) as Rgb;
}

function luminance(color: Rgb): number {
  return 0.2126 * decode(color[0]) + 0.7152 * decode(color[1]) + 0.0722 * decode(color[2]);
}

function ratio(one: Rgb, two: Rgb): number {
  const [high, low] = [luminance(one), luminance(two)].sort((x, y) => y - x) as [number, number];
  return (high + 0.05) / (low + 0.05);
}

function hex(color: Rgb): string {
  return `#${color
    .map((c) =>
      Math.round(c * 255)
        .toString(16)
        .padStart(2, '0'),
    )
    .join('')}`;
}

const THEMES: Theme[] = ['light', 'dark'];
const TEXT = 4.5;
const BOUNDARY = 3;

const SURFACES = ['background', 'surface', 'surface-muted', 'popover'];
const ROLES = ['success', 'warning', 'danger', 'info', 'neutral'];
const NAMED = [
  'protected',
  'severity-info',
  'severity-low',
  'severity-medium',
  'severity-high',
  'severity-critical',
  'lifecycle-active',
  'lifecycle-expiring',
  'lifecycle-expired',
  'lifecycle-rotating',
  'lifecycle-failed',
  'lifecycle-inactive',
  'drift-added',
  'drift-removed',
  'drift-modified',
  'drift-unchanged',
];

/** [text, background]: every pair the components put together. */
const TEXT_PAIRS: [string, string][] = [
  ...SURFACES.map((surface): [string, string] => ['foreground', surface]),
  ...SURFACES.map((surface): [string, string] => ['muted-foreground', surface]),
  ['foreground', 'muted'],
  ['foreground', 'accent'],
  ['foreground', 'secondary'],
  ['muted-foreground', 'muted'],
  ['primary-foreground', 'primary'],
  ['brand-foreground', 'brand'],
  ['brand', 'background'],
  ['brand', 'surface'],
  ['destructive-foreground', 'destructive'],
  ...ROLES.flatMap((role): [string, string][] => [
    [`status-${role}`, `status-${role}-subtle`],
    [`status-${role}`, 'surface'],
    [`status-${role}`, 'background'],
  ]),
  ...NAMED.map((state): [string, string] => [state, `${state}-subtle`]),
];

/** [mark, background]: edges and icons that carry meaning without text. */
const BOUNDARY_PAIRS: [string, string][] = [
  ...SURFACES.map((surface): [string, string] => ['input', surface]),
  ['input', 'muted'],
  ['ring', 'background'],
  ['ring', 'surface'],
  ['brand', 'surface'],
  ['brand', 'background'],
  ['muted-foreground', 'muted'],
  ['favorite', 'surface'],
  ['favorite', 'background'],
];

/** Opacity of the tint behind a swatch label, as written in features/projects/visual.tsx. */
const SWATCH_TINT = 0.12;

describe.each(THEMES)('%s theme', (theme) => {
  it.each(TEXT_PAIRS)('%s on %s is readable', (text, background) => {
    expect(ratio(rgb(theme, text), rgb(theme, background))).toBeGreaterThanOrEqual(TEXT);
  });

  it.each(BOUNDARY_PAIRS)('%s stands out from %s', (mark, background) => {
    expect(ratio(rgb(theme, mark), rgb(theme, background))).toBeGreaterThanOrEqual(BOUNDARY);
  });

  it.each(VISUAL_COLORS)('%s swatch label is readable on its tint', (color) => {
    for (const surface of SURFACES) {
      const tint = over(rgb(theme, `swatch-${color}`), SWATCH_TINT, rgb(theme, surface));
      expect(ratio(rgb(theme, `swatch-${color}-text`), tint), surface).toBeGreaterThanOrEqual(TEXT);
    }
  });

  it('matches the browser chrome color to the page background', () => {
    expect(THEME_COLORS[theme]).toBe(hex(rgb(theme, 'background')));
  });
});
