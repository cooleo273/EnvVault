import { AxeBuilder } from '@axe-core/playwright';
import { type BrowserContext, expect, type Page, test } from '@playwright/test';
import { pagesOf, seedWorld, type World } from './support/world';

const PHONE = { width: 390, height: 844 };
const DESKTOP = { width: 1440, height: 900 };

// A click that cannot land should fail in seconds, not use up the whole test.
test.use({ actionTimeout: 30_000 });
test.describe.configure({ mode: 'serial' });

let context: BrowserContext;
let page: Page;
let world: World;

test.beforeAll(async ({ browser }) => {
  test.setTimeout(600_000);
  // Seeded at desktop width: under next dev the dev tools badge covers dialog
  // buttons on a phone, which says nothing about the application.
  context = await browser.newContext({ viewport: DESKTOP });
  page = await context.newPage();
  world = await seedWorld(browser, page, 'pages');
});
test.afterAll(async () => {
  await context.close();
});

async function open(path: string) {
  await page.goto(path);
  await expect(page.locator('main')).toBeVisible();
  await page.waitForLoadState('networkidle').catch(() => undefined);
}

/**
 * The elements that reach past the right edge of the viewport and are not inside
 * something that scrolls sideways on purpose (a wide table in its own scroller).
 */
async function overflowing(): Promise<string[]> {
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

test('the overview shows what needs attention, with nothing invented', async () => {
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

test('the encryption tab says which key protects the workspace', async () => {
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

test('no page scrolls sideways on a phone or disagrees with its server render', async () => {
  test.setTimeout(600_000);
  await page.setViewportSize(PHONE);
  // React reports a server and client render that differ as a console error.
  const mismatches: string[] = [];
  const listen = (message: { type: () => string; text: () => string }) => {
    if (message.type() === 'error' && /hydrat/i.test(message.text())) {
      mismatches.push(message.text().slice(0, 400));
    }
  };
  page.on('console', listen);

  const failures: string[] = [];
  for (const [name, path] of pagesOf(world)) {
    mismatches.length = 0;
    await open(path);
    const offenders = await overflowing();
    if (offenders.length > 0) failures.push(`${name}\n    ${offenders.join('\n    ')}`);
    if (mismatches.length > 0) failures.push(`${name} hydration\n    ${mismatches.join('\n    ')}`);
  }
  page.off('console', listen);
  await page.setViewportSize(DESKTOP);
  expect(failures, failures.join('\n')).toEqual([]);
});

for (const scheme of ['light', 'dark'] as const) {
  test(`every page passes the WCAG 2.1 AA checks and has its landmarks in ${scheme}`, async () => {
    test.setTimeout(900_000);
    // The theme follows the system until a choice is made, and the seed made none.
    await page.emulateMedia({ colorScheme: scheme });

    const failures: string[] = [];
    for (const [name, path] of pagesOf(world)) {
      await open(path);
      const results = await new AxeBuilder({ page })
        .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
        // The dev tools badge is drawn by next dev, not by the application.
        .exclude('nextjs-portal')
        .analyze();
      for (const violation of results.violations) {
        const where = violation.nodes
          .slice(0, 3)
          .map((node) => node.target.join(' '))
          .join(' | ');
        failures.push(`${name}: ${violation.id} (${String(violation.nodes.length)}) ${where}`);
      }
      // A screen reader user finds the page by these: one title, one main region.
      const headings = await page.getByRole('heading', { level: 1 }).count();
      if (headings !== 1) failures.push(`${name}: ${String(headings)} level 1 headings`);
      if ((await page.getByRole('main').count()) !== 1) failures.push(`${name}: main landmark`);
    }
    expect(failures, failures.join('\n')).toEqual([]);
  });
}

test('the keyboard reaches the content first and never loses focus', async () => {
  await page.emulateMedia({ colorScheme: 'light' });
  await open(world.environment);
  await page.keyboard.press('Tab');
  const skip = page.getByRole('link', { name: 'Skip to main content' });
  await expect(skip).toBeFocused();
  await page.keyboard.press('Enter');
  await expect(page.locator('#main-content')).toBeFocused();

  // Twenty tab stops into the page: each lands on something visible with a name.
  const unnamed: string[] = [];
  for (let stop = 0; stop < 20; stop += 1) {
    await page.keyboard.press('Tab');
    const focused = await page.evaluate(() => {
      const element = document.activeElement;
      if (!element || element === document.body)
        return { lost: true, name: '', outline: '', tag: '' };
      const box = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      return {
        lost: box.width === 0 || box.height === 0,
        name: (
          element.getAttribute('aria-label') ??
          element.getAttribute('aria-labelledby') ??
          element.textContent
        ).trim(),
        // The focus ring is an outline or a box shadow, depending on the control.
        outline: `${style.outlineStyle}:${style.outlineWidth}:${style.boxShadow}`,
        tag: element.tagName.toLowerCase(),
      };
    });
    if (focused.lost) unnamed.push(`stop ${String(stop)}: focus is on nothing visible`);
    else if (focused.name === '' && focused.tag !== 'input')
      unnamed.push(`stop ${String(stop)}: <${focused.tag}> has no name`);
    else if (focused.outline.startsWith('none:') && focused.outline.endsWith(':none'))
      unnamed.push(`stop ${String(stop)}: "${focused.name.slice(0, 40)}" shows no focus ring`);
  }
  expect(unnamed, unnamed.join('\n')).toEqual([]);
});
