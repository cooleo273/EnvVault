import { randomUUID } from 'node:crypto';
import { type Browser, expect, type Page, test } from '@playwright/test';
import {
  completeOnboarding,
  newAccount,
  signUpAndVerify,
  type TestAccount,
} from './support/helpers';

// Synthetic values only; real credentials never go through automated tests.
const FIRST = `synthetic-e2e-first-${randomUUID().slice(0, 8)}`;
const SECOND = `synthetic-e2e-second-${randomUUID().slice(0, 8)}`;
const SHARED = `synthetic-e2e-shared-${randomUUID().slice(0, 8)}`;
const KEY = 'SYNTHETIC_API_TOKEN';
const SHARED_KEY = 'SYNTHETIC_SHARED_TOKEN';

function row(page: Page, key: string) {
  return page
    .getByRole('table', { name: 'Environment variables' })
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

async function grant(ownerPage: Page, account: TestAccount, roleKey: string) {
  const access = ownerPage.getByRole('region', { name: 'Access', exact: true });
  await access.getByLabel('Person').selectOption({ label: account.name });
  await access.getByLabel('Role').selectOption(roleKey);
  await access.getByRole('button', { name: 'Add grant' }).click();
  await expect(
    access.getByRole('list', { name: 'Environment grants' }).getByText(account.name),
  ).toBeVisible();
}

async function openEnvironment(page: Page, projectUrl: string, name: RegExp): Promise<string> {
  await page.goto(projectUrl);
  await page.getByRole('link', { name }).first().click();
  await expect(page).toHaveURL(/\/environments\/[0-9a-f-]{36}$/);
  return page.url();
}

/** Opens the first inbox row matching `name` and returns the request's URL. */
async function openFromInbox(page: Page, workspaceId: string, name: RegExp): Promise<string> {
  await page.goto(`/workspaces/${workspaceId}/approvals`);
  await expect(page.getByTestId('pending-review-count')).toContainText('1');
  await page
    .getByRole('table', { name: 'Approvals' })
    .getByRole('row', { name })
    .getByRole('link')
    .click();
  await expect(page).toHaveURL(/\/change-requests\/[0-9a-f-]{36}$/);
  return page.url();
}

async function approve(page: Page) {
  await page.getByRole('button', { name: 'Approve' }).click();
  const dialog = page.getByRole('dialog', { name: 'Approve this request' });
  await dialog.getByLabel(/^Comment/).fill('Reviewed the plan');
  await dialog.getByRole('button', { name: 'Approve' }).click();
  await expect(dialog).toBeHidden();
}

test('approvals: propose, review twice, apply, temporary access and a one time share', async ({
  browser,
}) => {
  test.setTimeout(600_000);
  const owner = newAccount('cr-owner');
  const author = newAccount('cr-author');
  const first = newAccount('cr-first');
  const second = newAccount('cr-second');
  const applier = newAccount('cr-applier');

  const ownerPage = await (await browser.newContext()).newPage();
  await signUpAndVerify(ownerPage, owner);
  const workspaceId = await completeOnboarding(ownerPage, 'Approvals Team');
  const base = `/workspaces/${workspaceId}`;

  const authorPage = await join(browser, ownerPage, workspaceId, author);
  const firstPage = await join(browser, ownerPage, workspaceId, first);
  const secondPage = await join(browser, ownerPage, workspaceId, second);
  const applierPage = await join(browser, ownerPage, workspaceId, applier);

  // A project with the default environments. Production is protected from the start.
  await ownerPage.goto(`${base}/projects/new`);
  await ownerPage.getByLabel('Project name').fill('Approvals Demo');
  await ownerPage.getByRole('button', { name: 'Create project' }).click();
  await expect(ownerPage).toHaveURL(/\/projects\/[0-9a-f-]{36}\?created=1$/, { timeout: 30_000 });
  const projectUrl = ownerPage.url().replace('?created=1', '');
  for (const account of [author, first, second, applier]) {
    await addToProject(ownerPage, projectUrl, account);
  }

  const productionUrl = await openEnvironment(ownerPage, projectUrl, /^Production/);
  await ownerPage.goto(`${productionUrl}/settings`);
  await grant(ownerPage, author, 'environment-writer');
  await grant(ownerPage, first, 'environment-approver');
  await grant(ownerPage, second, 'environment-approver');
  await grant(ownerPage, applier, 'environment-releaser');

  // While no approvals are asked for, the writer adds the first version directly.
  await authorPage.goto(productionUrl);
  await addVariable(authorPage, KEY, FIRST);

  await ownerPage.getByRole('button', { name: 'Edit protection' }).click();
  const protection = ownerPage.getByRole('dialog', { name: 'Protection settings' });
  await protection.getByLabel('Required approvals').fill('2');
  await protection.getByRole('button', { name: 'Save protection' }).click();
  await expect(ownerPage.getByText('Protection settings saved.')).toBeVisible();
  await ownerPage.goto(productionUrl);
  await expect(
    ownerPage.getByText('changes need 2 approvals through a change request'),
  ).toBeVisible();

  // The same edit is now a proposal, not a write.
  await authorPage.reload();
  await expect(authorPage.getByText('Changes need 2 approvals', { exact: true })).toBeVisible();
  await row(authorPage, KEY)
    .getByRole('button', { name: `Actions for ${KEY}` })
    .click();
  await authorPage.getByRole('menuitem', { name: 'Edit' }).click();
  const edit = authorPage.getByRole('dialog', { name: `Edit ${KEY}` });
  await edit.getByRole('switch', { name: /Replace the value/ }).click();
  await edit.getByLabel(/^Value/).fill(SECOND);
  await edit.getByRole('button', { name: 'Propose change' }).click();
  const propose = authorPage.getByRole('dialog', { name: 'Propose change' });
  await expect(propose.getByLabel(/^Title/)).toHaveValue(`Update ${KEY}`);
  await propose.getByLabel(/^Description/).fill('Scheduled rotation');
  await propose.getByRole('checkbox', { name: new RegExp(first.name) }).check();
  await propose.getByRole('checkbox', { name: new RegExp(second.name) }).check();
  await propose.getByRole('button', { name: 'Create change request' }).click();
  await authorPage
    .getByRole('dialog', { name: 'Change request created' })
    .getByRole('link', { name: 'View request' })
    .click();
  await expect(authorPage).toHaveURL(/\/change-requests\/[0-9a-f-]{36}$/);
  const requestUrl = authorPage.url();
  await expect(authorPage.getByTestId('change-request-status')).toHaveText('Pending review');
  await expect(authorPage.getByTestId('approval-count')).toHaveText('0 of 2');
  await expect(authorPage.getByText(SECOND)).toHaveCount(0);
  // The author cannot review their own request.
  await expect(authorPage.getByRole('button', { name: 'Approve' })).toHaveCount(0);

  // Nothing changed yet: still the first version.
  await authorPage.goto(productionUrl);
  await expect(row(authorPage, KEY).getByTestId('secret-version')).toHaveText('v1');

  // The first reviewer finds it in the inbox and approves.
  expect(await openFromInbox(firstPage, workspaceId, new RegExp(`Update ${KEY}`))).toBe(requestUrl);
  await expect(firstPage.getByText(SECOND)).toHaveCount(0);
  await approve(firstPage);
  await expect(firstPage.getByTestId('approval-count')).toHaveText('1 of 2');
  await expect(firstPage.getByRole('button', { name: 'Approve' })).toHaveCount(0);

  // One approval is not enough to apply.
  await applierPage.goto(requestUrl);
  await expect(applierPage.getByTestId('change-request-status')).toHaveText('Pending review');
  await expect(applierPage.getByText(/Needs 1 more approval/)).toBeVisible();
  await expect(applierPage.getByRole('button', { name: 'Apply' })).toHaveCount(0);

  await openFromInbox(secondPage, workspaceId, new RegExp(`Update ${KEY}`));
  await approve(secondPage);
  await expect(secondPage.getByTestId('change-request-status')).toHaveText('Approved');
  await expect(secondPage.getByTestId('approval-count')).toHaveText('2 of 2');
  // A reviewer is not an applier.
  await expect(secondPage.getByRole('button', { name: 'Apply' })).toHaveCount(0);

  await applierPage.reload();
  await applierPage.getByRole('button', { name: 'Apply' }).click();
  await applierPage
    .getByRole('alertdialog', { name: 'Apply this request?' })
    .getByRole('button', { name: 'Apply' })
    .click();
  await expect(applierPage.getByTestId('change-request-status')).toHaveText('Applied');
  const activity = applierPage.getByRole('list', { name: 'Activity' });
  await expect(activity).toContainText('Approved');
  await expect(activity).toContainText('Applied');

  // A new version exists and the old one is still in the history.
  await authorPage.reload();
  await expect(row(authorPage, KEY).getByTestId('secret-version')).toHaveText('v2');
  await row(authorPage, KEY)
    .getByRole('button', { name: `Actions for ${KEY}` })
    .click();
  await authorPage.getByRole('menuitem', { name: 'History' }).click();
  const history = authorPage.getByRole('dialog', { name: `History of ${KEY}` });
  await expect(history.getByTestId('version-row')).toHaveCount(2);
  await authorPage.keyboard.press('Escape');
  await expect(history).toBeHidden();

  // A reviewer has no access to values and asks for it for an hour.
  await firstPage.goto(`${base}/temporary-access`);
  await expect(firstPage.getByText('No active temporary access')).toBeVisible();
  await firstPage.getByRole('button', { name: 'Grant or request access' }).click();
  const access = firstPage.getByRole('dialog');
  await access.getByLabel(/^Project/).selectOption({ label: 'Approvals Demo' });
  await access.getByLabel(/^Environment/).selectOption({ label: 'Production (protected)' });
  await expect(access.getByText(/You cannot grant access here/)).toBeVisible();
  await access.getByLabel(/^Role/).selectOption('environment-reader');
  await expect(access.getByRole('list', { name: /^Permissions of/ })).toContainText('secret:read');
  await access.getByLabel(/^Reason/).fill('Checking the rotated token during the release');
  await access.getByRole('button', { name: 'Request access' }).click();
  await expect(firstPage.getByRole('dialog', { name: 'Access requested' })).toBeVisible();
  await firstPage.getByRole('link', { name: 'View request' }).click();
  await expect(firstPage.getByTestId('change-request-status')).toHaveText('Pending review');

  // The owner approves, which grants the access straight away.
  await openFromInbox(ownerPage, workspaceId, /Temporary access/);
  await expect(
    ownerPage.getByText('Checking the rotated token during the release').first(),
  ).toBeVisible();
  await approve(ownerPage);
  await expect(ownerPage.getByTestId('change-request-status')).toHaveText('Applied');
  await ownerPage.goto(`${base}/temporary-access`);
  const grants = ownerPage.getByRole('table', { name: 'Temporary access' });
  const grantRow = grants.getByRole('row', { name: new RegExp(first.name) });
  await expect(grantRow).toContainText('Active');
  await expect(grantRow).toContainText('secret:read');
  await expect(grantRow).toContainText('Production');
  await firstPage.goto(`${base}/temporary-access`);
  await expect(
    firstPage.getByRole('table', { name: 'Temporary access' }).getByRole('row', { name: /you/ }),
  ).toContainText('left');

  await grantRow.getByRole('button', { name: `Revoke access for ${first.name}` }).click();
  await ownerPage.getByRole('alertdialog').getByRole('button', { name: 'Revoke' }).click();
  await expect(ownerPage.getByText('No active temporary access')).toBeVisible();
  await ownerPage.getByLabel('Status', { exact: true }).selectOption('revoked');
  await expect(grants.getByRole('row', { name: new RegExp(first.name) })).toContainText('Revoked');
  await firstPage.goto('/notifications');
  const firstNotices = firstPage.getByRole('list', { name: 'Notifications' });
  await expect(firstNotices).toContainText('You were asked to review a change request');
  await expect(firstNotices).toContainText('Your access request was approved');
  await expect(firstNotices).toContainText('Your temporary access to Production was revoked');

  // Sharing: the owner prepares a value in Development and lets the author share from there.
  const developmentUrl = await openEnvironment(ownerPage, projectUrl, /^Development/);
  await addVariable(ownerPage, SHARED_KEY, SHARED);
  await ownerPage.goto(`${developmentUrl}/settings`);
  await grant(ownerPage, author, 'environment-sharer');

  await authorPage.goto(developmentUrl);
  await row(authorPage, SHARED_KEY)
    .getByRole('button', { name: `Actions for ${SHARED_KEY}` })
    .click();
  await authorPage.getByRole('menuitem', { name: 'Share' }).click();
  const share = authorPage.getByRole('dialog', { name: `Share ${SHARED_KEY}` });
  await expect(share.getByRole('radio', { name: 'Named recipient' })).toBeChecked();
  await share.getByLabel(/^Recipient/).selectOption({ label: `${second.name} (${second.email})` });
  await share.getByRole('button', { name: 'Share', exact: true }).click();
  await expect(authorPage.getByTestId('share-created')).toContainText(
    `${second.name} can now open ${SHARED_KEY}`,
  );
  await authorPage.getByRole('button', { name: 'Done' }).click();
  await authorPage.goto(`${developmentUrl}/shares`);
  const shares = authorPage.getByRole('table', { name: 'Secret shares' });
  await expect(shares.getByRole('row', { name: new RegExp(SHARED_KEY) })).toContainText('0 of 1');
  await expect(authorPage.getByText(SHARED)).toHaveCount(0);

  // The recipient reveals it once. A second page loaded before that is refused afterwards.
  const stalePage = await secondPage.context().newPage();
  await stalePage.goto('/shares');
  await expect(stalePage.getByRole('button', { name: `Reveal ${SHARED_KEY}` })).toBeEnabled();
  await secondPage.goto('/shares');
  await expect(secondPage.getByText(SHARED)).toHaveCount(0);
  await secondPage.getByRole('button', { name: `Reveal ${SHARED_KEY}` }).click();
  await expect(secondPage.getByText('No retrievals left.')).toBeVisible();
  await expect(secondPage.getByText(SHARED)).toHaveCount(0);
  await secondPage.getByRole('button', { name: `Show ${SHARED_KEY}` }).click();
  await expect(secondPage.getByTestId('shared-value')).toHaveText(SHARED);

  await stalePage.bringToFront();
  await stalePage.getByRole('button', { name: `Reveal ${SHARED_KEY}` }).click();
  await expect(
    stalePage.getByRole('alert').filter({ hasText: 'This share is no longer available.' }),
  ).toBeVisible();
  await expect(stalePage.getByText(SHARED)).toHaveCount(0);
  await stalePage.goto('/notifications');
  await expect(stalePage.getByRole('list', { name: 'Notifications' })).toContainText(
    'A secret value was shared with you',
  );

  // The sharer sees both attempts in the retrieval history, and hears about the opening.
  await authorPage.reload();
  const shareRow = shares.getByRole('row', { name: new RegExp(SHARED_KEY) });
  await expect(shareRow).toContainText('1 of 1');
  await expect(shareRow).toContainText('Used up');
  await shareRow.getByRole('button', { name: /^Details/ }).click();
  const retrievals = authorPage.getByRole('list', { name: 'Retrieval history' });
  await expect(retrievals).toContainText('Retrieved');
  await expect(retrievals).toContainText('Refused');
  await authorPage.goto('/notifications');
  await expect(authorPage.getByRole('list', { name: 'Notifications' })).toContainText(
    'A value you shared was opened',
  );
});
