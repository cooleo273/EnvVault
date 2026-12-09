import { randomUUID } from 'node:crypto';
import { expect, test } from '@playwright/test';
import { completeOnboarding, newAccount, signUpAndVerify } from './support/helpers';

// Synthetic values only.
const VALUE = `synthetic-nav-${randomUUID().slice(0, 8)}`;
const KEY = 'SYNTHETIC_PAYMENT_TOKEN';

test('navigation: sidebar position, breadcrumb switcher and search by name', async ({ page }) => {
  test.setTimeout(180_000);
  await signUpAndVerify(page, newAccount('nav'));
  const workspaceId = await completeOnboarding(page, 'Nav Team');

  await page.goto(`/workspaces/${workspaceId}/projects/new`);
  await page.getByLabel('Project name').fill('Checkout');
  await page.getByRole('button', { name: 'Create project' }).click();
  await expect(page).toHaveURL(/\/projects\/[0-9a-f-]{36}\?created=1$/, { timeout: 30_000 });
  const projectUrl = page.url().replace('?created=1', '');

  // The sidebar shows the workspace's projects and this project's environments.
  const main = page.getByRole('navigation', { name: 'Main' });
  const projects = main.getByRole('list', { name: 'Projects in Nav Team' });
  await expect(projects.getByRole('link', { name: 'Checkout' })).toHaveAttribute(
    'aria-current',
    'location',
  );
  const environments = projects.getByRole('list', { name: 'Environments of Checkout' });
  await environments.getByRole('link', { name: /^Development/ }).click();
  await expect(page).toHaveURL(/\/environments\/[0-9a-f-]{36}$/);
  const developmentUrl = page.url();
  await expect(environments.getByRole('link', { name: /^Development/ })).toHaveAttribute(
    'aria-current',
    'location',
  );

  await page.getByRole('button', { name: 'Add variable' }).first().click();
  const add = page.getByRole('dialog', { name: 'Add variable' });
  await add.getByLabel(/^Name/).fill(KEY);
  await add.getByLabel(/^Value/).fill(VALUE);
  await add.getByRole('button', { name: 'Add variable' }).click();
  await expect(add).toBeHidden();

  // Workspace, project and environment in the breadcrumb; the last one switches.
  const breadcrumb = page.getByRole('navigation', { name: 'Breadcrumb' });
  await expect(breadcrumb.getByRole('link', { name: 'Nav Team' })).toHaveAttribute(
    'href',
    `/workspaces/${workspaceId}`,
  );
  await expect(breadcrumb.getByRole('link', { name: 'Checkout' })).toHaveAttribute(
    'href',
    new URL(projectUrl).pathname,
  );
  await page.goto(`${developmentUrl}/readiness`);
  await breadcrumb
    .getByRole('button', { name: 'Switch environment (current: Development)' })
    .click();
  await page.getByRole('menuitem', { name: /^Staging/ }).click();
  await expect(
    breadcrumb.getByRole('button', { name: 'Switch environment (current: Staging)' }),
  ).toBeVisible();
  // Switching keeps the reader on the same view of the other environment.
  await expect(page).toHaveURL(/\/environments\/[0-9a-f-]{36}\/readiness$/);
  expect(page.url()).not.toBe(`${developmentUrl}/readiness`);

  // Search by name from anywhere; the palette shows names and never a value.
  await page.goto('/dashboard');
  await page.keyboard.press('Control+k');
  const dialog = page.getByRole('dialog', { name: 'Search' });
  const input = dialog.getByRole('combobox', { name: 'Search by name' });
  await input.fill('payment');
  const hit = dialog.getByRole('option', { name: new RegExp(KEY) });
  await expect(hit).toContainText('Checkout, Development');
  await expect(dialog).not.toContainText(VALUE);
  await input.fill('check');
  await expect(dialog.getByRole('option', { name: 'Checkout' })).toBeVisible();
  await input.fill('develop');
  await expect(dialog.getByRole('option', { name: /^Development/ })).toBeVisible();
  await input.fill('nav te');
  await expect(dialog.getByRole('option', { name: 'Nav Team' })).toBeVisible();
  // A value is not a name: searching for it finds nothing.
  await input.fill(VALUE);
  await expect(dialog.getByRole('status')).toHaveText('No matches.');

  await input.fill('payment');
  await expect(hit).toBeVisible();
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(`${developmentUrl}?q=${KEY}`);
  await expect(
    page.getByRole('table', { name: 'Environment variables' }).getByRole('row', {
      name: new RegExp(KEY),
    }),
  ).toBeVisible();
  await expect(page.locator('body')).not.toContainText(VALUE);

  // On a phone the same tree is in the navigation drawer.
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole('button', { name: 'Open navigation' }).click();
  const drawer = page.getByRole('dialog', { name: 'Navigation' });
  await drawer
    .getByRole('list', { name: 'Environments of Checkout' })
    .getByRole('link', { name: /^Production/ })
    .click();
  await expect(drawer).toBeHidden();
  await expect(page.getByRole('heading', { name: 'Production', level: 2 })).toBeVisible();
});
