import { join } from 'node:path';
import { type BrowserContext, expect, type Page, test } from '@playwright/test';
import { seedWorld, type World } from './support/world';

/**
 * Pictures of the main pages in both themes, compared with committed baselines.
 *
 * It runs only with SCREENSHOTS=1, which CI sets. Fonts and antialiasing differ
 * between machines, so a baseline made on a laptop fails on the runner: the
 * baselines are generated there (the workflow says how) and never locally.
 *
 * Synthetic data only (see support/world.ts). Values stay masked: nothing here
 * reveals one.
 */
const VIEWPORT = { width: 1280, height: 800 };
const STYLE = join(import.meta.dirname, 'support/screenshot.css');

test.describe.configure({ mode: 'serial' });
test.use({ actionTimeout: 30_000 });

let context: BrowserContext;
let page: Page;
let world: World;

test.beforeAll(async ({ browser }) => {
  test.setTimeout(600_000);
  context = await browser.newContext({ viewport: VIEWPORT });
  page = await context.newPage();
  world = await seedWorld(browser, page, 'pictures');
});
test.afterAll(async () => {
  await context.close();
});

function mainPages(): [string, string][] {
  const { workspace, project, environment } = world;
  return [
    ['dashboard', '/dashboard'],
    ['projects', '/projects'],
    ['workspace', workspace],
    ['approvals', `${workspace}/approvals`],
    ['security-lifecycle', `${workspace}/security/lifecycle?unmanaged=1`],
    ['security-monitoring', `${workspace}/security/monitoring`],
    ['security-encryption', `${workspace}/security/encryption`],
    ['project', project],
    ['compare', `${project}/compare`],
    ['machines', `${project}/machines`],
    ['variables', environment],
    ['snapshots', `${environment}/snapshots`],
    ['credential', world.lifecycle],
    ['change-request', world.changeRequest],
  ];
}

for (const scheme of ['light', 'dark'] as const) {
  test(`main pages look as recorded in ${scheme}`, async () => {
    test.setTimeout(600_000);
    // The theme follows the system until a choice is made, and the seed made none.
    await page.emulateMedia({ colorScheme: scheme, reducedMotion: 'reduce' });
    for (const [name, path] of mainPages()) {
      await page.goto(path);
      await expect(page.locator('main')).toBeVisible();
      await page.waitForLoadState('networkidle').catch(() => undefined);
      await page.evaluate(() => document.fonts.ready);
      // Soft, so one changed page does not hide the state of the others.
      await expect.soft(page).toHaveScreenshot(`${name}-${scheme}.png`, {
        fullPage: true,
        animations: 'disabled',
        stylePath: STYLE,
        // Dates, generated addresses and counters differ between runs by a few
        // glyphs. A layout or color regression moves far more than this.
        maxDiffPixelRatio: 0.01,
      });
    }
  });
}
