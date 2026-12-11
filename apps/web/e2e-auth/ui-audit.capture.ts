import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { type Browser, expect, test } from '@playwright/test';
import { pagesOf, seedWorld } from './support/world';

/**
 * Screenshots of every main page at a desktop and a phone width, for a design
 * review. Not a test: it asserts only that each page rendered. It runs when
 * UI_AUDIT=1 and writes to ui-audit/, which is not committed.
 *
 * Synthetic data only (see support/world.ts). No value shown here opens anything.
 */
const VIEWPORTS = {
  desktop: { width: 1440, height: 900 },
  mobile: { width: 390, height: 844 },
} as const;
const OUT = join(process.cwd(), process.env.UI_AUDIT_DIR ?? 'ui-audit');

async function capture(browser: Browser, state: string | undefined, pages: [string, string][]) {
  for (const [viewport, size] of Object.entries(VIEWPORTS)) {
    mkdirSync(join(OUT, viewport), { recursive: true });
    const context = await browser.newContext({
      viewport: size,
      // The theme follows the system by default, so this is what selects it.
      colorScheme: process.env.UI_AUDIT_SCHEME === 'dark' ? 'dark' : 'light',
      ...(state ? { storageState: state } : {}),
    });
    const page = await context.newPage();
    for (const [name, path] of pages) {
      await page.goto(path);
      await expect(page.locator('body')).toBeVisible();
      // Skeletons and toasts are not what is being reviewed.
      await page.waitForLoadState('networkidle').catch(() => undefined);
      await page.screenshot({ path: join(OUT, viewport, `${name}.png`), fullPage: true });
    }
    await context.close();
  }
}

test('capture every main page', async ({ browser }) => {
  test.setTimeout(1_200_000);
  const context = await browser.newContext({ viewport: VIEWPORTS.desktop });
  const world = await seedWorld(browser, await context.newPage(), 'audit-owner');

  const state = join(OUT, 'state.json');
  mkdirSync(OUT, { recursive: true });
  await context.storageState({ path: state });
  await context.close();

  await capture(browser, undefined, [
    ['00-login', '/login'],
    ['01-signup', '/signup'],
    ['02-forgot-password', '/forgot-password'],
  ]);
  await capture(browser, state, pagesOf(world));
});
