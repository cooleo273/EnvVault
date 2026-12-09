import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { type Browser, expect, type Page, test } from '@playwright/test';
import { completeOnboarding, newAccount, signUpAndVerify } from './support/helpers';

/**
 * Screenshots of every main page at a desktop and a phone width, for a design
 * review. Not a test: it asserts only that each page rendered. It runs when
 * UI_AUDIT=1 and writes to ui-audit/, which is not committed.
 *
 * Synthetic data only. No value shown here opens anything.
 */
const VIEWPORTS = {
  desktop: { width: 1440, height: 900 },
  mobile: { width: 390, height: 844 },
} as const;
const OUT = join(process.cwd(), process.env.UI_AUDIT_DIR ?? 'ui-audit');
const VALUE = 'synthetic-audit-value-0000';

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

async function addVariable(page: Page, key: string) {
  await page.getByRole('button', { name: 'Add variable' }).first().click();
  const add = page.getByRole('dialog', { name: 'Add variable' });
  await add.getByLabel(/^Name/).fill(key);
  await add.getByLabel(/^Value/).fill(VALUE);
  await add.getByRole('button', { name: 'Add variable' }).click();
  await expect(add).toBeHidden();
}

test('capture every main page', async ({ browser }) => {
  test.setTimeout(1_200_000);
  const owner = newAccount('audit-owner');
  const context = await browser.newContext({ viewport: VIEWPORTS.desktop });
  const page = await context.newPage();
  await signUpAndVerify(page, owner);
  const workspaceId = await completeOnboarding(page, 'Acme Platform');
  const workspace = `/workspaces/${workspaceId}`;

  await page.goto(`${workspace}/projects/new`);
  await page.getByLabel('Project name').fill('Payments API');
  await page.getByRole('button', { name: 'Create project' }).click();
  await expect(page).toHaveURL(/\/projects\/[0-9a-f-]{36}\?created=1$/, { timeout: 60_000 });
  const project = new URL(page.url()).pathname;

  await page.goto(project);
  await page
    .getByRole('link', { name: /^Development/ })
    .first()
    .click();
  await expect(page).toHaveURL(/\/environments\/[0-9a-f-]{36}$/);
  const environment = new URL(page.url()).pathname;
  for (const key of ['DATABASE_URL', 'STRIPE_API_KEY', 'SESSION_SECRET', 'FEATURE_FLAGS']) {
    await addVariable(page, key);
  }
  // A second, empty project shows what an environment without variables looks like.
  await page.goto(`${workspace}/projects/new`);
  await page.getByLabel('Project name').fill('Marketing Site');
  await page.getByRole('button', { name: 'Create project' }).click();
  await expect(page).toHaveURL(/\/projects\/[0-9a-f-]{36}\?created=1$/, { timeout: 60_000 });
  const emptyProject = new URL(page.url()).pathname;

  const state = join(OUT, 'state.json');
  mkdirSync(OUT, { recursive: true });
  await context.storageState({ path: state });
  await context.close();

  await capture(browser, undefined, [
    ['00-login', '/login'],
    ['01-signup', '/signup'],
    ['02-forgot-password', '/forgot-password'],
  ]);
  await capture(browser, state, [
    ['10-dashboard', '/dashboard'],
    ['11-projects', '/projects'],
    ['12-workspaces', '/workspaces'],
    ['13-members', '/members'],
    ['14-notifications', '/notifications'],
    ['15-shares', '/shares'],
    ['16-audit-logs', '/audit-logs'],
    ['17-integrations', '/integrations'],
    ['18-settings-profile', '/settings/profile'],
    ['19-settings-security', '/settings/security'],
    ['20-workspace-overview', workspace],
    ['21-workspace-projects', `${workspace}/projects`],
    ['22-workspace-new-project', `${workspace}/projects/new`],
    ['23-workspace-members', `${workspace}/members`],
    ['24-workspace-invitations', `${workspace}/invitations`],
    ['25-workspace-approvals', `${workspace}/approvals`],
    ['26-workspace-temporary-access', `${workspace}/temporary-access`],
    ['27-security-lifecycle', `${workspace}/security/lifecycle`],
    ['28-security-lifecycle-unmanaged', `${workspace}/security/lifecycle?unmanaged=1`],
    ['29-security-monitoring', `${workspace}/security/monitoring`],
    ['30-workspace-settings', `${workspace}/settings`],
    ['40-project-overview', project],
    ['41-project-environments', `${project}/environments`],
    ['42-project-new-environment', `${project}/environments/new`],
    ['43-project-compare', `${project}/compare`],
    ['44-project-members', `${project}/members`],
    ['45-project-machines', `${project}/machines`],
    ['46-project-change-requests', `${project}/change-requests`],
    ['47-project-activity', `${project}/activity`],
    ['48-project-settings', `${project}/settings`],
    ['49-project-integrations', `${project}/integrations`],
    ['50-integrations-vercel', `${project}/integrations/vercel`],
    ['51-integrations-github-actions', `${project}/integrations/github-actions`],
    ['52-integrations-jobs', `${project}/integrations/jobs`],
    ['53-integrations-approvals', `${project}/integrations/approvals`],
    ['54-integrations-automation', `${project}/integrations/automation`],
    ['60-environment-variables', environment],
    ['61-environment-settings', `${environment}/settings`],
    ['62-environment-snapshots', `${environment}/snapshots`],
    ['63-environment-readiness', `${environment}/readiness`],
    ['64-environment-shares', `${environment}/shares`],
    ['70-empty-project', emptyProject],
    ['80-not-found', `${workspace}/projects/00000000-0000-7000-8000-000000000000`],
  ]);
});
