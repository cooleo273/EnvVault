import { expect, type Page, test } from '@playwright/test';
import { pagesOf, seedWorld } from './support/world';

const PHONE = { width: 390, height: 844 };
const DESKTOP = { width: 1440, height: 900 };

// A click that cannot land should fail in seconds, not use up the whole test.
test.use({ actionTimeout: 30_000 });

/**
 * The elements that reach past the right edge of the viewport and are not inside
 * something that scrolls sideways on purpose (a wide table in its own scroller).
 */
async function overflowing(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const width = document.documentElement.clientWidth;
    if (document.documentElement.scrollWidth <= width) return [];
    const scrolls = (element: Element | null): boolean => {
      for (let at = element; at && at !== document.body; at = at.parentElement) {
        const { overflowX } = getComputedStyle(at);
        if (overflowX === 'auto' || overflowX === 'scroll' || overflowX === 'hidden') return true;
      }
      return false;
    };
    const found: string[] = [];
    for (const element of document.body.querySelectorAll('*')) {
      const box = element.getBoundingClientRect();
      if (box.width === 0 || box.right <= width + 1) continue;
      if (scrolls(element.parentElement)) continue;
      const classes = typeof element.className === 'string' ? element.className.slice(0, 80) : '';
      found.push(
        `${element.tagName.toLowerCase()}.${classes} right=${String(Math.round(box.right))}`,
      );
      if (found.length === 5) break;
    }
    return found.length > 0
      ? found
      : [`document is ${String(document.documentElement.scrollWidth)} px wide`];
  });
}

test('no page scrolls sideways on a phone or disagrees with its server render', async ({
  browser,
}) => {
  test.setTimeout(900_000);
  // Seeded at desktop width: under next dev the dev tools badge covers dialog
  // buttons on a phone, which says nothing about the application.
  const context = await browser.newContext({ viewport: DESKTOP });
  const page = await context.newPage();
  const world = await seedWorld(browser, page, 'mobile');

  await test.step('the overview shows what needs attention, with nothing invented', async () => {
    await page.goto('/dashboard');
    // The seed's failed rotation and its protection change each raised an alert.
    await expect(page.getByTestId('overview-open-alerts-count')).toHaveText(/^[1-9]\d*$/);
    await page
      .getByRole('region', { name: 'Open alerts' })
      .getByRole('listitem')
      .first()
      .getByRole('link')
      .click();
    await expect(page).toHaveURL(/\/security\/monitoring\?alert=[0-9a-f-]{36}$/);
    await page.goto('/dashboard');
    // No integration was ever checked and no expiry was recorded: both say so, neither guesses.
    await expect(page.getByTestId('overview-drift-count')).toHaveText('0');
    await expect(page.getByTestId('overview-expiring-credentials-count')).toHaveText('0');
    await expect(page.getByRole('region', { name: 'Approvals waiting for you' })).toBeVisible();
    await expect(page.getByRole('region', { name: 'System status' })).toContainText(
      'API operational',
    );
  });

  await test.step('the encryption tab says which key protects the workspace', async () => {
    await page.goto(`${world.workspace}/security/lifecycle`);
    await page
      .getByRole('navigation', { name: 'Security sections' })
      .getByRole('link', { name: 'Encryption' })
      .click();
    await expect(page).toHaveURL(/\/security\/encryption$/);
    await expect(page.getByTestId('key-provider-name')).toHaveText('EnvVault platform key');
    await expect(page.getByTestId('key-status')).toHaveText('Active');
    // This stack runs on a local keyring, where there is no workspace key to change.
    await expect(page.getByTestId('key-mode-note')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Rotate key' })).toHaveCount(0);
  });

  await page.setViewportSize(PHONE);

  // React reports a server and client render that differ as a console error.
  const mismatches: string[] = [];
  page.on('console', (message) => {
    if (message.type() === 'error' && /hydrat/i.test(message.text())) {
      mismatches.push(message.text().slice(0, 400));
    }
  });

  const failures: string[] = [];
  for (const [name, path] of pagesOf(world)) {
    mismatches.length = 0;
    await page.goto(path);
    await expect(page.locator('main')).toBeVisible();
    await page.waitForLoadState('networkidle').catch(() => undefined);
    const offenders = await overflowing(page);
    if (offenders.length > 0) failures.push(`${name}\n    ${offenders.join('\n    ')}`);
    if (mismatches.length > 0) failures.push(`${name} hydration\n    ${mismatches.join('\n    ')}`);
  }
  expect(failures, failures.join('\n')).toEqual([]);
  await context.close();
});
