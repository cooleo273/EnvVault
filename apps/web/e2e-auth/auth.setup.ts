import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { expect, test as setup } from '@playwright/test';
import { completeOnboarding, newAccount, signUpAndVerify } from './support/helpers';

/** Creates the shared signed-in user (with one workspace) for the "authenticated" project. */
setup('register, verify and onboard the shared test user', async ({ page }) => {
  const account = newAccount('shared');
  await signUpAndVerify(page, account);
  const workspaceId = await completeOnboarding(page, 'Shared Workspace');
  mkdirSync('e2e-auth/.auth', { recursive: true });
  writeFileSync('e2e-auth/.auth/account.json', JSON.stringify({ ...account, workspaceId }));
  await page.context().storageState({ path: 'e2e-auth/.auth/user.json' });
});

// No project or environment has this id. The page answers 404, which still compiles its route.
const NOBODY = '00000000-0000-7000-8000-000000000000';

/**
 * Signed in routes compile on first visit too (see warmup.setup.ts); do that once here.
 * The list covers every route a spec clicks through to, because a link whose target is
 * still compiling on a busy machine outlasts the wait of the assertion that follows it.
 */
setup('compile the signed in routes', async ({ browser }) => {
  setup.setTimeout(600_000);
  const { workspaceId } = JSON.parse(readFileSync('e2e-auth/.auth/account.json', 'utf8')) as {
    workspaceId: string;
  };
  const workspace = `/workspaces/${workspaceId}`;
  const project = `${workspace}/projects/${NOBODY}`;
  const environment = `${project}/environments/${NOBODY}`;
  const context = await browser.newContext({ storageState: 'e2e-auth/.auth/user.json' });
  // Plain requests with the session cookies: some pages redirect in the browser, which would
  // abort a page navigation, and compiling needs only the server render.
  for (const path of [
    '/dashboard',
    '/projects',
    '/workspaces',
    '/workspaces/new',
    '/members',
    '/notifications',
    '/shares',
    '/settings/profile',
    '/settings/security',
    '/design-system',
    workspace,
    ...[
      'projects',
      'projects/new',
      'members',
      'invitations',
      'approvals',
      'temporary-access',
      'security/lifecycle',
      'security/monitoring',
      'settings',
    ].map((page) => `${workspace}/${page}`),
    project,
    ...[
      'environments',
      'environments/new',
      'members',
      'machines',
      'change-requests',
      `change-requests/${NOBODY}`,
      'compare',
      'activity',
      'settings',
      'integrations',
      'integrations/vercel',
      'integrations/github-actions',
      'integrations/jobs',
      'integrations/approvals',
      'integrations/automation',
    ].map((page) => `${project}/${page}`),
    environment,
    ...[
      'settings',
      'snapshots',
      'shares',
      'readiness',
      `lifecycle/${NOBODY}`,
      `rotations/${NOBODY}`,
    ].map((page) => `${environment}/${page}`),
  ]) {
    const response = await context.request.get(path, { timeout: 120_000 });
    expect(response.status(), path).toBeLessThan(500);
  }
  await context.close();
});
