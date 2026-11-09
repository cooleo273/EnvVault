import { randomUUID } from 'node:crypto';
import { expect, type Locator, type Page, test } from '@playwright/test';
import { completeOnboarding, newAccount, signUpAndVerify } from './support/helpers';

// Synthetic values; the API talks to e2e/support/vercel-standin.mjs, never to Vercel.
const TOKEN = 'e2e-synthetic-vercel-token-000111222333';
const VALUE = 'synthetic-e2e-vercel-value-31c9';

async function confirmPasswordIfAsked(page: Page, password: string, expected: Locator) {
  const stepUp = page.getByRole('dialog', { name: 'Confirm your password' });
  await expect(stepUp.or(expected).first()).toBeVisible({ timeout: 30_000 });
  if (await stepUp.isVisible()) {
    await stepUp.getByLabel('Password').fill(password);
    await stepUp.getByRole('button', { name: 'Confirm' }).click();
  }
  await expect(expected).toBeVisible({ timeout: 30_000 });
}

// Toasts stack over the bottom right of the page and Sonner stops their timers while the pointer
// is over them, so a click aimed at a button underneath keeps them on screen until the test times out.
async function waitForToastsToClear(page: Page) {
  await page.mouse.move(0, 0);
  await expect(page.locator('[data-sonner-toast]')).toHaveCount(0);
}

test.describe('Vercel integration', () => {
  test('connects, links, maps and synchronises after a preview', async ({ page }) => {
    test.setTimeout(240_000);
    const account = newAccount('vercel');
    await signUpAndVerify(page, account);
    const workspaceId = await completeOnboarding(page, 'Deploy Team');
    await page.goto(`/workspaces/${workspaceId}/projects/new`);
    await page.getByLabel('Project name').fill(`Site ${randomUUID().slice(0, 6)}`);
    await page.getByRole('button', { name: 'Create project' }).click();
    await expect(page).toHaveURL(/\/projects\/[0-9a-f-]{36}\?created=1$/, { timeout: 30_000 });
    const projectUrl = page.url().replace('?created=1', '');

    await page
      .getByRole('link', { name: /^Development/ })
      .first()
      .click();
    await expect(page.getByText('No variables yet')).toBeVisible({ timeout: 30_000 });
    await page.getByRole('button', { name: 'Add variable' }).first().click();
    const add = page.getByRole('dialog', { name: 'Add variable' });
    await add.getByLabel(/^Name/).fill('API_TOKEN');
    await add.getByLabel(/^Value/).fill(VALUE);
    await add.getByRole('button', { name: 'Add variable' }).click();
    await expect(add).toBeHidden({ timeout: 30_000 });

    await page.goto(`${projectUrl}/integrations`);
    await page.getByRole('link', { name: /Vercel/ }).click();
    await expect(page.getByText('Vercel is not connected')).toBeVisible({ timeout: 30_000 });

    await page.getByRole('button', { name: 'Connect Vercel' }).click();
    const connect = page.getByRole('dialog', { name: 'Connect Vercel' });
    await connect.getByLabel(/^Access token/).fill(TOKEN);
    await connect.getByLabel(/^Team id/).fill('team_e2e');
    await connect.getByRole('button', { name: 'Connect' }).click();
    const card = page.getByRole('article', { name: /Vercel connection/ });
    await confirmPasswordIfAsked(page, account.password, card);
    await expect(card.getByText('active', { exact: true })).toBeVisible();
    // The token is never shown again.
    expect(await page.content()).not.toContain(TOKEN);

    await waitForToastsToClear(page);
    await card.getByRole('button', { name: 'Search' }).click();
    await card
      .getByRole('list', { name: 'Vercel projects' })
      .getByRole('button', { name: 'Link' })
      .click();
    await confirmPasswordIfAsked(page, account.password, card.getByText(/project e2e-web/));

    await waitForToastsToClear(page);
    const mappingForm = card.getByRole('form', { name: 'Add a mapping' });
    await mappingForm.getByRole('button', { name: 'Add mapping' }).click();
    const mappings = card.getByRole('list', { name: 'Environment mappings' });
    await confirmPasswordIfAsked(
      page,
      account.password,
      mappings.getByText(/Development → Vercel Preview/),
    );

    await waitForToastsToClear(page);
    await mappings.getByRole('button', { name: 'Preview sync' }).click();
    const dialog = page.getByRole('dialog', { name: 'Synchronise to Vercel' });
    await expect(dialog.getByRole('list', { name: 'Planned changes' })).toContainText('API_TOKEN', {
      timeout: 30_000,
    });
    await expect(dialog).not.toContainText(VALUE);
    await dialog.getByRole('button', { name: 'Write 1 changes to Vercel' }).click();
    const result = page.getByTestId('sync-result');
    await confirmPasswordIfAsked(page, account.password, result);
    await expect(result).toContainText('succeeded');
    await expect(result).toContainText('Redeploy in Vercel');
    expect(await page.content()).not.toContain(VALUE);

    await page.setViewportSize({ width: 375, height: 800 });
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(
      375,
    );
    await page.setViewportSize({ width: 1280, height: 720 });

    await page.goto(`${projectUrl}/integrations`);
    const providers = page.getByRole('list', { name: 'Providers' });
    await expect(providers.getByText('Docker')).toBeVisible({ timeout: 30_000 });
    // A runtime client has no account to be connected to, so it shows no status at all.
    await expect(providers.getByRole('listitem').filter({ hasText: 'Docker' })).toContainText(
      'Nothing to monitor',
    );
    await expect(page.getByRole('table', { name: 'Connections' })).toContainText('e2e-web');

    await page.goto(`${projectUrl}/integrations/jobs`);
    const history = page.getByRole('table', { name: 'Jobs' });
    await expect(history).toContainText('Succeeded', { timeout: 30_000 });
    await history.getByRole('link').first().click();
    await expect(page.getByRole('heading', { name: /Synchronisation job/ })).toBeVisible({
      timeout: 30_000,
    });
    await expect(page.getByText('Attempt 1')).toBeVisible();
    expect(await page.content()).not.toContain(VALUE);

    await page.goto(`${projectUrl}/integrations/automation`);
    await page.getByRole('button', { name: 'New rule' }).click({ timeout: 30_000 });
    const form = page.getByRole('form', { name: 'New automation rule' });
    await form.getByLabel(/^Name/).fill('Saved sync');
    await form.getByRole('button', { name: 'Create rule' }).click();
    const rules = page.getByRole('list', { name: 'Rules' });
    await confirmPasswordIfAsked(page, account.password, rules.getByText('Saved sync'));
    await expect(rules.getByText('Off', { exact: true })).toBeVisible();

    await page.goto('/notifications');
    await expect(page.getByRole('heading', { name: 'Notifications' })).toBeVisible({
      timeout: 30_000,
    });
  });
});
