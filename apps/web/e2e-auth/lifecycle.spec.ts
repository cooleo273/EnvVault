import { randomUUID } from 'node:crypto';
import { type Browser, expect, type Page, test } from '@playwright/test';
import {
  completeOnboarding,
  newAccount,
  signUpAndVerify,
  type TestAccount,
} from './support/helpers';

// Synthetic values only; real credentials never go through automated tests.
const INITIAL = `synthetic-e2e-initial-${randomUUID().slice(0, 8)}`;
const REPLACEMENT = `synthetic-e2e-rotation-value-${randomUUID().slice(0, 8)}`;
const MANUAL_KEY = 'SYNTHETIC_MANUAL_TOKEN';
const NO_EXPIRY_KEY = 'SYNTHETIC_NO_EXPIRY_TOKEN';
const MANAGED_KEY = 'SYNTHETIC_MANAGED_TOKEN';
const FAILING_KEY = 'SYNTHETIC_FAILING_TOKEN';
const PROTECTED_KEY = 'SYNTHETIC_PROTECTED_TOKEN';

function row(page: Page, key: string) {
  return page
    .getByRole('table', { name: 'Environment variables' })
    .getByRole('row', { name: new RegExp(key) });
}

function credentialRow(page: Page, key: string) {
  return page
    .getByRole('table', { name: 'Credentials' })
    .getByRole('row', { name: new RegExp(key) });
}

async function addVariable(page: Page, key: string, value: string) {
  await page.getByRole('button', { name: 'Add variable' }).first().click();
  const add = page.getByRole('dialog', { name: 'Add variable' });
  await add.getByLabel(/^Name/).fill(key);
  await add.getByLabel(/^Value/).fill(value);
  await add.getByRole('button', { name: 'Add variable' }).click();
  await expect(add).toBeHidden();
  await expect(row(page, key).getByTestId('secret-version')).toHaveText('v1');
}

/** Invites `account` from the owner's page; the invitee signs up and accepts in a new context. */
async function join(
  browser: Browser,
  ownerPage: Page,
  workspaceId: string,
  account: TestAccount,
): Promise<Page> {
  await ownerPage.goto(`/workspaces/${workspaceId}/invitations`);
  await ownerPage.getByLabel('Email address').fill(account.email);
  await ownerPage.getByRole('button', { name: 'Invite', exact: true }).click();
  await expect(
    ownerPage.getByRole('table', { name: 'Workspace invitations' }).getByText(account.email),
  ).toBeVisible();
  const page = await (await browser.newContext()).newPage();
  await signUpAndVerify(page, account);
  await page
    .getByRole('list', { name: 'Invitations for you' })
    .getByRole('button', { name: /Accept/ })
    .click();
  await expect(page).toHaveURL(new RegExp(`/workspaces/${workspaceId}\\?joined=1$`));
  return page;
}

async function addToProject(ownerPage: Page, projectUrl: string, account: TestAccount) {
  await ownerPage.goto(`${projectUrl}/members`);
  await ownerPage
    .getByLabel('Workspace member')
    .selectOption({ label: `${account.name} (${account.email})` });
  await ownerPage.getByLabel('Project role', { exact: true }).selectOption('project-viewer');
  await ownerPage.getByRole('button', { name: 'Add to project' }).click();
  await expect(
    ownerPage.getByRole('list', { name: 'Project members' }).getByText(account.name),
  ).toBeVisible();
}

async function grant(ownerPage: Page, account: TestAccount, roleKey: string, roleName: string) {
  const access = ownerPage.getByRole('region', { name: 'Access', exact: true });
  await access.getByLabel('Person').selectOption({ label: account.name });
  await access.getByLabel('Role').selectOption(roleKey);
  await access.getByRole('button', { name: 'Add grant' }).click();
  await expect(
    access
      .getByRole('list', { name: 'Environment grants' })
      .getByRole('listitem')
      .filter({ hasText: account.name })
      .filter({ hasText: roleName }),
  ).toBeVisible();
}

async function openEnvironment(page: Page, projectUrl: string, name: RegExp): Promise<string> {
  await page.goto(projectUrl);
  await page.getByRole('link', { name }).first().click();
  await expect(page).toHaveURL(/\/environments\/[0-9a-f-]{36}$/);
  return page.url();
}

/** Opens the lifecycle page of `key` through the variable's own menu. Returns its URL. */
async function openLifecycle(page: Page, environmentUrl: string, key: string): Promise<string> {
  await page.goto(environmentUrl);
  await row(page, key)
    .getByRole('button', { name: `Actions for ${key}` })
    .click();
  await page.getByRole('menuitem', { name: 'Lifecycle' }).click();
  await expect(page).toHaveURL(/\/lifecycle\/[0-9a-f-]{36}$/);
  await expect(page.getByRole('heading', { level: 3, name: key })).toBeVisible();
  return page.url();
}

async function createPolicy(
  page: Page,
  fill?: (dialog: ReturnType<Page['getByRole']>) => Promise<void>,
) {
  await page.getByRole('button', { name: 'Create policy' }).first().click();
  const dialog = page.getByRole('dialog', { name: 'Create lifecycle policy' });
  await fill?.(dialog);
  await dialog.getByRole('button', { name: 'Save policy' }).click();
  await expect(dialog).toBeHidden();
  await expect(page.getByTestId('policy-summary')).toBeVisible();
}

async function useMockProvider(
  dialog: ReturnType<Page['getByRole']>,
  settings: Record<string, string> = {},
) {
  await dialog.getByLabel('Rotation mode').selectOption('MANAGED');
  await dialog.getByLabel(/^Rotation provider/).selectOption({ label: 'Mock provider' });
  for (const [label, value] of Object.entries(settings)) {
    await dialog.getByLabel(label, { exact: true }).selectOption(value);
  }
}

/** The worker picks rotations up on a poll, so the page is reloaded until the status shows. */
async function expectRotationStatus(page: Page, status: string) {
  await expect(async () => {
    await page.reload();
    await expect(page.getByTestId('rotation-status')).toHaveText(status, { timeout: 3_000 });
  }).toPass({ timeout: 60_000 });
}

async function startRotation(page: Page, key: string, button = 'Start rotation') {
  await page.getByRole('button', { name: 'Rotate now' }).click();
  const dialog = page.getByRole('dialog', { name: `Rotate ${key}` });
  await expect(dialog.getByRole('list', { name: 'What this rotation needs' })).toBeVisible();
  return { dialog, submit: dialog.getByRole('button', { name: button }) };
}

test('lifecycle: policies, rotations, approvals, alerts and detection rules', async ({
  browser,
}) => {
  test.setTimeout(900_000);
  const owner = newAccount('lc-owner');
  const operator = newAccount('lc-operator');
  const viewer = newAccount('lc-viewer');

  const ownerPage = await (await browser.newContext()).newPage();
  await signUpAndVerify(ownerPage, owner);
  const workspaceId = await completeOnboarding(ownerPage, 'Lifecycle Team');
  const base = `/workspaces/${workspaceId}`;
  const operatorPage = await join(browser, ownerPage, workspaceId, operator);
  const viewerPage = await join(browser, ownerPage, workspaceId, viewer);

  await ownerPage.goto(`${base}/projects/new`);
  await ownerPage.getByLabel('Project name').fill('Lifecycle Demo');
  await ownerPage.getByRole('button', { name: 'Create project' }).click();
  await expect(ownerPage).toHaveURL(/\/projects\/[0-9a-f-]{36}\?created=1$/, { timeout: 30_000 });
  const projectUrl = ownerPage.url().replace('?created=1', '');
  await addToProject(ownerPage, projectUrl, operator);
  await addToProject(ownerPage, projectUrl, viewer);

  const developmentUrl = await openEnvironment(ownerPage, projectUrl, /^Development/);
  for (const key of [MANUAL_KEY, NO_EXPIRY_KEY, MANAGED_KEY, FAILING_KEY]) {
    await addVariable(ownerPage, key, INITIAL);
  }

  let manualLifecycleUrl = '';

  await test.step('the dashboard lists credentials without a policy only when asked', async () => {
    await ownerPage.goto(base);
    await ownerPage
      .getByRole('navigation', { name: 'Workspace sections' })
      .getByRole('link', { name: 'Security' })
      .click();
    await expect(ownerPage).toHaveURL(new RegExp(`${base}/security/lifecycle$`));
    await expect(ownerPage.getByRole('heading', { name: 'Secret Lifecycle' })).toBeVisible();
    await expect(ownerPage.getByText('No credentials have a lifecycle policy')).toBeVisible();
    await expect(ownerPage.getByTestId('summary-managed')).toHaveText('0');
    await ownerPage.getByLabel('Show credentials without a policy').check();
    await expect(ownerPage).toHaveURL(/unmanaged=1/);
    await expect(credentialRow(ownerPage, MANUAL_KEY)).toContainText('No policy');
    await expect(credentialRow(ownerPage, MANUAL_KEY)).toContainText('Development');
    await expect(ownerPage.getByText(INITIAL)).toHaveCount(0);
  });

  await test.step('a manual policy with a near expiry shows as expiring soon', async () => {
    manualLifecycleUrl = await openLifecycle(ownerPage, developmentUrl, MANUAL_KEY);
    await expect(ownerPage.getByTestId('lifecycle-status')).toHaveText('No policy');
    const expires = new Date(Date.now() + 5 * 86_400_000).toISOString().slice(0, 10);
    await createPolicy(ownerPage, async (dialog) => {
      await dialog.getByLabel('Expiry date').fill(expires);
    });
    await expect(ownerPage.getByTestId('lifecycle-status')).toHaveText('Expiring soon');
    await expect(ownerPage.getByTestId('policy-summary')).toContainText('Manual');
    // Nothing was set for the warnings, so the built in thresholds apply and the page says so.
    const effective = ownerPage.getByRole('row', { name: /Expiry warnings/ });
    await expect(effective).toContainText('30, 14, 7, 1 days before expiry');
    await expect(effective).toContainText('built in default');

    await ownerPage.goto(`${base}/security/lifecycle`);
    await expect(credentialRow(ownerPage, MANUAL_KEY)).toContainText('Expiring soon');
    await expect(ownerPage.getByTestId('summary-expiringSoon')).toHaveText('1');
    await expect(ownerPage.getByTestId('summary-managed')).toHaveText('1');
    await ownerPage.getByLabel('Status').selectOption('EXPIRED');
    await expect(ownerPage.getByText('No matching credentials')).toBeVisible();
    await ownerPage.getByLabel('Status').selectOption('EXPIRING_SOON');
    await expect(credentialRow(ownerPage, MANUAL_KEY)).toBeVisible();
  });

  await test.step('a policy without an expiry shows an unknown expiry', async () => {
    await openLifecycle(ownerPage, developmentUrl, NO_EXPIRY_KEY);
    await createPolicy(ownerPage);
    await expect(ownerPage.getByTestId('lifecycle-status')).toHaveText('Unknown expiry');
    await expect(ownerPage.getByTestId('policy-expiry')).toHaveText('Unknown');
    await ownerPage.goto(`${base}/security/lifecycle`);
    await expect(credentialRow(ownerPage, NO_EXPIRY_KEY)).toContainText('Unknown expiry');
    await expect(ownerPage.getByTestId('summary-unknownExpiry')).toHaveText('1');
  });

  await test.step('a manual rotation stores the typed replacement without showing it', async () => {
    await ownerPage.goto(manualLifecycleUrl);
    const { dialog, submit } = await startRotation(ownerPage, MANUAL_KEY);
    await expect(submit).toBeDisabled();
    const field = dialog.getByLabel(/^Replacement value/);
    await expect(field).toHaveAttribute('type', 'password');
    await field.fill(REPLACEMENT);
    await dialog.getByLabel(/^Reason/).fill('Scheduled replacement');
    await submit.click();
    await expect(ownerPage).toHaveURL(/\/rotations\/[0-9a-f-]{36}$/);
    expect(ownerPage.url()).not.toContain(REPLACEMENT);
    await expectRotationStatus(ownerPage, 'Succeeded');
    await expect(ownerPage.getByTestId('previous-version')).toHaveText('1');
    await expect(ownerPage.getByTestId('new-version')).toHaveText('2');
    await expect(ownerPage.getByText('Scheduled replacement')).toBeVisible();
    expect(await ownerPage.locator('body').innerText()).not.toContain(REPLACEMENT);
    expect(await ownerPage.content()).not.toContain(REPLACEMENT);

    await ownerPage.goto(manualLifecycleUrl);
    // No expiry was given for the replacement, so the old date no longer applies to anything.
    await expect(ownerPage.getByTestId('lifecycle-status')).toHaveText('Unknown expiry');
    await expect(ownerPage.getByTestId('rotation-row')).toHaveCount(1);
    await expect(ownerPage.getByTestId('rotation-row')).toContainText('Succeeded');
    expect(await ownerPage.content()).not.toContain(REPLACEMENT);
    await ownerPage.goto(developmentUrl);
    await expect(row(ownerPage, MANUAL_KEY).getByTestId('secret-version')).toHaveText('v2');
  });

  await test.step('a managed rotation with the mock provider completes every step', async () => {
    await openLifecycle(ownerPage, developmentUrl, MANAGED_KEY);
    await createPolicy(ownerPage, async (dialog) => {
      await useMockProvider(dialog);
    });
    await expect(ownerPage.getByTestId('policy-summary')).toContainText('Mock provider');
    const { dialog, submit } = await startRotation(ownerPage, MANAGED_KEY);
    await expect(dialog.getByLabel(/^Replacement value/)).toHaveCount(0);
    await submit.click();
    await expect(ownerPage).toHaveURL(/\/rotations\/[0-9a-f-]{36}$/);
    await expectRotationStatus(ownerPage, 'Succeeded');
    const steps = ownerPage.getByTestId('rotation-step');
    await expect(steps).toHaveCount(8);
    for (const step of await steps.all()) {
      await expect(step).toHaveAttribute('data-state', 'done');
      await expect(step).toContainText('Done');
    }
    await expect(ownerPage.getByTestId('rotation-validation')).toHaveText('Valid');
    await expect(ownerPage.getByTestId('external-state')).toContainText('Confirmed');
  });

  await test.step('a failing managed rotation shows its error and raises an alert', async () => {
    await openLifecycle(ownerPage, developmentUrl, FAILING_KEY);
    await createPolicy(ownerPage, async (dialog) => {
      await useMockProvider(dialog, { 'Fail at': 'create', Failure: 'permanent' });
    });
    const { submit } = await startRotation(ownerPage, FAILING_KEY);
    await submit.click();
    await expect(ownerPage).toHaveURL(/\/rotations\/[0-9a-f-]{36}$/);
    await expectRotationStatus(ownerPage, 'Failed');
    await expect(ownerPage.getByTestId('rotation-error')).toContainText(/ROTATION_[A-Z_]+/);
    await expect(ownerPage.getByTestId('new-version')).toHaveText('Not stored');
    await expect(
      ownerPage.getByTestId('rotation-step').filter({ hasText: 'Create the replacement' }),
    ).toHaveAttribute('data-state', 'failed');

    await ownerPage.goto(`${base}/security/lifecycle`);
    await expect(credentialRow(ownerPage, FAILING_KEY)).toContainText('Rotation failed');
    await expect(ownerPage.getByTestId('summary-failedRotations')).toHaveText('1');

    await ownerPage
      .getByRole('navigation', { name: 'Security sections' })
      .getByRole('link', { name: 'Security Monitoring' })
      .click();
    await expect(ownerPage).toHaveURL(new RegExp(`${base}/security/monitoring$`));
    const alerts = ownerPage.getByRole('table', { name: 'Security alerts' });
    const alertRow = alerts.getByRole('row', {
      name: new RegExp(`Rotation of ${FAILING_KEY} failed`),
    });
    await expect(alertRow).toContainText('Open');
    await expect(alertRow).toContainText('High');
    await expect(ownerPage.getByRole('region', { name: 'Rotation failures' })).toBeVisible();
  });

  await test.step('the alert is acknowledged and then resolved', async () => {
    await ownerPage
      .getByRole('table', { name: 'Security alerts' })
      .getByRole('link', { name: `Rotation of ${FAILING_KEY} failed` })
      .click();
    await expect(ownerPage).toHaveURL(/alert=[0-9a-f-]{36}/);
    // Other alerts (the expiry warning of the first credential) may be open as well.
    const openBefore = Number(await ownerPage.getByTestId('alerts-open').innerText());
    expect(openBefore).toBeGreaterThanOrEqual(1);
    const panel = ownerPage.getByTestId('alert-panel');
    await expect(panel.getByTestId('alert-status')).toHaveText('Open');
    await expect(panel).toContainText(FAILING_KEY);
    await panel.getByRole('button', { name: 'Acknowledge' }).click();
    await expect(panel.getByTestId('alert-status')).toHaveText('Acknowledged');
    await panel.getByLabel('Assign to').selectOption({ label: owner.name });
    await panel.getByRole('button', { name: 'Save assignee' }).click();
    await expect(panel.getByTestId('alert-assignee')).toHaveText(owner.name);
    await panel.getByRole('button', { name: 'Resolve' }).click();
    await expect(panel.getByTestId('alert-status')).toHaveText('Resolved');
    await expect(panel.getByRole('button', { name: 'Resolve' })).toHaveCount(0);
    await ownerPage.keyboard.press('Escape');
    await expect(panel).toBeHidden();
    await expect(ownerPage).not.toHaveURL(/alert=/);
    await expect(ownerPage.getByTestId('alerts-resolved')).toHaveText('1');
    await expect(ownerPage.getByTestId('alerts-open')).toHaveText(String(openBefore - 1));
  });

  await test.step('a detection rule threshold is edited and marked customized', async () => {
    const rules = ownerPage.getByRole('region', { name: 'Detection rules' });
    const rule = rules.getByRole('row', { name: /Many values revealed/ });
    await expect(rule).toContainText('Default');
    await rule.getByRole('button', { name: 'Edit rule Many values revealed' }).click();
    const dialog = ownerPage.getByRole('dialog', { name: 'Edit rule: Many values revealed' });
    await dialog.getByLabel(/^Threshold/).fill('42');
    await dialog.getByRole('button', { name: 'Save rule' }).click();
    await expect(dialog).toBeHidden();
    await expect(rule).toContainText('Customized');
    await expect(rules.getByTestId('rule-threshold-access.excessive_reveals')).toHaveText('42');
  });

  await test.step('a protected rotation asks for the password and waits for approval', async () => {
    const productionUrl = await openEnvironment(ownerPage, projectUrl, /^Production/);
    await ownerPage.goto(`${productionUrl}/settings`);
    await grant(ownerPage, operator, 'environment-writer', 'Secret writer');
    await grant(ownerPage, operator, 'environment-rotator', 'Credential rotator');

    await operatorPage.goto(productionUrl);
    await addVariable(operatorPage, PROTECTED_KEY, INITIAL);

    await openLifecycle(ownerPage, productionUrl, PROTECTED_KEY);
    await expect(ownerPage.getByRole('button', { name: 'Rotate now' })).toHaveCount(0);
    await createPolicy(ownerPage, async (dialog) => {
      await useMockProvider(dialog);
      await dialog.getByRole('switch', { name: 'Require approval before every rotation' }).click();
    });
    await expect(ownerPage.getByRole('row', { name: /Approval before rotation/ })).toContainText(
      'Required',
    );

    const lifecycleUrl = ownerPage.url();
    await operatorPage.goto(lifecycleUrl);
    // A rotator starts rotations but does not edit the policy.
    await expect(operatorPage.getByRole('button', { name: 'Edit policy' })).toHaveCount(0);
    const first = await startRotation(operatorPage, PROTECTED_KEY, 'Request rotation');
    await expect(first.dialog.getByTestId('approval-notice')).toBeVisible();
    await first.submit.click();
    const stepUp = operatorPage.getByRole('dialog', { name: 'Confirm your password' });
    await stepUp.getByLabel(/^Password/).fill(operator.password);
    await stepUp.getByRole('button', { name: 'Confirm' }).click();
    await expect(operatorPage).toHaveURL(/\/rotations\/[0-9a-f-]{36}$/);
    await expect(operatorPage.getByTestId('rotation-status')).toHaveText('Awaiting approval');
    await expect(operatorPage.getByRole('link', { name: 'View the change request' })).toBeVisible();

    // Cancelling is possible while the rotation waits for its approval.
    await operatorPage.getByRole('button', { name: 'Cancel rotation' }).click();
    await operatorPage
      .getByRole('alertdialog', { name: 'Cancel this rotation?' })
      .getByRole('button', { name: 'Cancel rotation' })
      .click();
    await expect(operatorPage.getByTestId('rotation-status')).toHaveText('Cancelled');
    await expect(operatorPage.getByRole('button', { name: 'Cancel rotation' })).toHaveCount(0);

    await operatorPage.goto(lifecycleUrl);
    const second = await startRotation(operatorPage, PROTECTED_KEY, 'Request rotation');
    await second.submit.click();
    // The password confirmation from a moment ago may still be valid.
    const status = operatorPage.getByTestId('rotation-status');
    await expect(stepUp.or(status)).toBeVisible();
    if (await stepUp.isVisible()) {
      await stepUp.getByLabel(/^Password/).fill(operator.password);
      await stepUp.getByRole('button', { name: 'Confirm' }).click();
    }
    await expect(status).toHaveText('Awaiting approval');
    const rotationUrl = operatorPage.url();
    await operatorPage.getByRole('link', { name: 'View the change request' }).click();
    await expect(operatorPage).toHaveURL(/\/change-requests\/[0-9a-f-]{36}$/);
    const requestUrl = operatorPage.url();
    await expect(operatorPage.getByTestId('change-request-status')).toHaveText('Pending review');
    await expect(operatorPage.getByText('Credential rotation').first()).toBeVisible();
    await expect(operatorPage.getByTestId('rotation-request')).toContainText(PROTECTED_KEY);
    // The requester cannot approve, and nobody applies a rotation by hand.
    await expect(operatorPage.getByRole('button', { name: 'Approve' })).toHaveCount(0);
    await expect(operatorPage.getByRole('button', { name: 'Apply' })).toHaveCount(0);

    await ownerPage.goto(`${base}/approvals`);
    await expect(
      ownerPage
        .getByRole('table', { name: 'Approvals' })
        .getByRole('row', { name: new RegExp(`Rotate ${PROTECTED_KEY}`) }),
    ).toContainText('Credential rotation');
    await ownerPage.goto(requestUrl);
    await ownerPage.getByRole('button', { name: 'Approve' }).click();
    const approve = ownerPage.getByRole('dialog', { name: 'Approve this request' });
    await approve.getByRole('button', { name: 'Approve' }).click();
    await expect(approve).toBeHidden();
    await expect(ownerPage.getByTestId('change-request-status')).toHaveText(
      'Approved and released',
    );
    await expect(ownerPage.getByRole('button', { name: 'Apply' })).toHaveCount(0);
    await ownerPage.getByRole('link', { name: 'View the rotation' }).click();
    await expect(ownerPage).toHaveURL(rotationUrl);
    await expectRotationStatus(ownerPage, 'Succeeded');
    await expect(ownerPage.getByTestId('rotation-validation')).toHaveText('Valid');

    await operatorPage.goto('/notifications');
    await expect(operatorPage.getByRole('list', { name: 'Notifications' })).toContainText(
      'A credential was rotated',
    );
  });

  await test.step('a project viewer sees lifecycle metadata without any controls', async () => {
    await viewerPage.goto(manualLifecycleUrl);
    await expect(viewerPage.getByRole('heading', { level: 3, name: MANUAL_KEY })).toBeVisible();
    await expect(viewerPage.getByTestId('lifecycle-status')).toHaveText('Unknown expiry');
    await expect(viewerPage.getByTestId('policy-summary')).toContainText('Manual');
    await expect(viewerPage.getByTestId('rotation-row')).toHaveCount(1);
    for (const name of [
      'Rotate now',
      'Edit policy',
      'Create policy',
      'Delete policy',
      'Pause schedule',
      'Verify now',
    ]) {
      await expect(viewerPage.getByRole('button', { name })).toHaveCount(0);
    }
    await viewerPage.getByTestId('rotation-row').getByRole('link').click();
    await expect(viewerPage.getByTestId('rotation-status')).toHaveText('Succeeded');
    await expect(viewerPage.getByRole('button', { name: 'Retry' })).toHaveCount(0);
    await expect(viewerPage.getByRole('button', { name: 'Cancel rotation' })).toHaveCount(0);
    expect(await viewerPage.content()).not.toContain(REPLACEMENT);
  });

  await test.step('a member without audit access cannot open security monitoring', async () => {
    await viewerPage.goto(`${base}/security/lifecycle`);
    await expect(viewerPage.getByRole('heading', { name: 'Secret Lifecycle' })).toBeVisible();
    await expect(
      viewerPage.getByRole('navigation', { name: 'Security sections' }).getByRole('link'),
    ).toHaveCount(1);
    await viewerPage.goto(`${base}/security/monitoring`);
    await expect(viewerPage.getByTestId('access-denied')).toBeVisible();
    await expect(viewerPage.getByRole('table', { name: 'Security alerts' })).toHaveCount(0);
    await expect(viewerPage.getByRole('region', { name: 'Detection rules' })).toHaveCount(0);
    await expect(viewerPage.getByText(FAILING_KEY)).toHaveCount(0);
  });
});
