import { type Browser, expect, type Page } from '@playwright/test';
import { completeOnboarding, newAccount, signUpAndVerify, type TestAccount } from './helpers';

/** Synthetic. It opens nothing and is safe to appear in a screenshot. */
export const SEED_VALUE = 'synthetic-seed-value-0000';
export const SEED_KEYS = ['DATABASE_URL', 'STRIPE_API_KEY', 'SESSION_SECRET', 'FEATURE_FLAGS'];
const FAILING_KEY = 'SYNTHETIC_FAILING_TOKEN';
const PROTECTED_KEY = 'SYNTHETIC_PROTECTED_TOKEN';

export interface World {
  owner: TestAccount;
  workspace: string;
  project: string;
  emptyProject: string;
  environment: string;
  production: string;
  snapshot: string;
  machine: string;
  changeRequest: string;
  lifecycle: string;
  rotation: string;
}

function row(page: Page, key: string) {
  return page
    .getByRole('table', { name: 'Environment variables' })
    .getByRole('row', { name: new RegExp(key) });
}

async function addVariable(page: Page, key: string) {
  await page.getByRole('button', { name: 'Add variable' }).first().click();
  const add = page.getByRole('dialog', { name: 'Add variable' });
  await add.getByLabel(/^Name/).fill(key);
  await add.getByLabel(/^Value/).fill(SEED_VALUE);
  await add.getByRole('button', { name: 'Add variable' }).click();
  await expect(add).toBeHidden();
  await expect(row(page, key)).toBeVisible();
}

async function createProject(page: Page, workspace: string, name: string): Promise<string> {
  await page.goto(`${workspace}/projects/new`);
  await page.getByLabel('Project name').fill(name);
  await page.getByRole('button', { name: 'Create project' }).click();
  await expect(page).toHaveURL(/\/projects\/[0-9a-f-]{36}\?created=1$/, { timeout: 60_000 });
  return new URL(page.url()).pathname;
}

async function openEnvironment(page: Page, project: string, name: RegExp): Promise<string> {
  await page.goto(project);
  await page.getByRole('link', { name }).first().click();
  await expect(page).toHaveURL(/\/environments\/[0-9a-f-]{36}$/);
  return new URL(page.url()).pathname;
}

async function confirmPassword(page: Page, password: string) {
  const stepUp = page.getByRole('dialog', { name: 'Confirm your password' });
  await stepUp.getByLabel('Password').fill(password);
  await stepUp.getByRole('button', { name: 'Confirm' }).click();
}

async function takeSnapshot(page: Page, environment: string): Promise<string> {
  await page.goto(`${environment}/snapshots`);
  await page.getByRole('button', { name: 'Take snapshot' }).first().click();
  const snap = page.getByRole('dialog', { name: 'Take snapshot' });
  await snap.getByLabel('Description').fill('Before the release');
  await snap.getByRole('button', { name: 'Save snapshot' }).click();
  await expect(page).toHaveURL(/\/snapshots\/[0-9a-f-]{36}$/);
  return new URL(page.url()).pathname;
}

async function createMachine(page: Page, project: string, password: string): Promise<string> {
  await page.goto(`${project}/machines`);
  await page.getByRole('button', { name: 'New identity' }).first().click();
  const wizard = page.getByRole('dialog');
  await wizard.getByLabel(/^Name/).fill('Deploy pipeline');
  await wizard.getByRole('button', { name: 'Next' }).click();
  await wizard.getByLabel('Access to Development').selectOption({ label: 'Runtime loader' });
  await wizard.getByRole('button', { name: 'Next' }).click();
  await wizard.getByRole('button', { name: 'Create identity' }).click();
  await confirmPassword(page, password);
  const reveal = page.getByTestId('credential-reveal');
  await expect(reveal).toBeVisible({ timeout: 30_000 });
  await reveal.getByLabel('I stored the credential somewhere safe').check();
  await reveal.getByRole('button', { name: 'Done' }).click();
  await expect(page).toHaveURL(/\/machines\/[0-9a-f-]{36}$/);
  return new URL(page.url()).pathname;
}

/** A managed rotation against the mock provider that fails, which also raises an alert. */
async function failRotation(page: Page, environment: string) {
  await page.goto(environment);
  await row(page, FAILING_KEY)
    .getByRole('button', { name: `Actions for ${FAILING_KEY}` })
    .click();
  await page.getByRole('menuitem', { name: 'Lifecycle' }).click();
  await expect(page).toHaveURL(/\/lifecycle\/[0-9a-f-]{36}$/);
  const lifecycle = new URL(page.url()).pathname;

  await page.getByRole('button', { name: 'Create policy' }).first().click();
  const policy = page.getByRole('dialog', { name: 'Create lifecycle policy' });
  await policy.getByLabel('Rotation mode').selectOption('MANAGED');
  await policy.getByLabel(/^Rotation provider/).selectOption({ label: 'Mock provider' });
  await policy.getByLabel('Fail at', { exact: true }).selectOption('create');
  await policy.getByLabel('Failure', { exact: true }).selectOption('permanent');
  await policy.getByRole('button', { name: 'Save policy' }).click();
  await expect(policy).toBeHidden();

  await page.getByRole('button', { name: 'Rotate now' }).click();
  const rotate = page.getByRole('dialog', { name: `Rotate ${FAILING_KEY}` });
  await rotate.getByRole('button', { name: 'Start rotation' }).click();
  await expect(page).toHaveURL(/\/rotations\/[0-9a-f-]{36}$/);
  const rotation = new URL(page.url()).pathname;
  // The worker picks rotations up on a poll.
  await expect(async () => {
    await page.reload();
    await expect(page.getByTestId('rotation-status')).toHaveText('Failed', { timeout: 3_000 });
  }).toPass({ timeout: 60_000 });
  return { lifecycle, rotation };
}

/** Invites `account` from the owner's page; the invitee signs up and accepts in a new context. */
async function join(browser: Browser, ownerPage: Page, workspace: string, account: TestAccount) {
  await ownerPage.goto(`${workspace}/invitations`);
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
  await expect(page).toHaveURL(/\?joined=1$/);
  return page;
}

/**
 * A protected environment is written only through a direct grant, and nobody
 * grants themselves, so the request comes from a second member. Production then
 * asks for one approval and the member's next edit becomes a request.
 */
async function proposeChange(
  browser: Browser,
  ownerPage: Page,
  workspace: string,
  project: string,
  production: string,
): Promise<string> {
  const author = newAccount('world-author');
  const page = await join(browser, ownerPage, workspace, author);

  await ownerPage.goto(`${project}/members`);
  await ownerPage
    .getByLabel('Workspace member')
    .selectOption({ label: `${author.name} (${author.email})` });
  await ownerPage.getByLabel('Project role', { exact: true }).selectOption('project-viewer');
  await ownerPage.getByRole('button', { name: 'Add to project' }).click();
  await expect(
    ownerPage.getByRole('list', { name: 'Project members' }).getByText(author.name),
  ).toBeVisible();

  await ownerPage.goto(`${production}/settings`);
  const access = ownerPage.getByRole('region', { name: 'Access', exact: true });
  await access.getByLabel('Person').selectOption({ label: author.name });
  await access.getByLabel('Role').selectOption('environment-writer');
  await access.getByRole('button', { name: 'Add grant' }).click();
  await expect(
    access.getByRole('list', { name: 'Environment grants' }).getByText(author.name),
  ).toBeVisible();

  await page.goto(production);
  await addVariable(page, PROTECTED_KEY);

  await ownerPage.getByRole('button', { name: 'Edit protection' }).click();
  const protection = ownerPage.getByRole('dialog', { name: 'Protection settings' });
  await protection.getByLabel('Required approvals').fill('1');
  await protection.getByRole('button', { name: 'Save protection' }).click();
  await expect(ownerPage.getByText('Protection settings saved.')).toBeVisible();

  await page.reload();
  await row(page, PROTECTED_KEY)
    .getByRole('button', { name: `Actions for ${PROTECTED_KEY}` })
    .click();
  await page.getByRole('menuitem', { name: 'Edit' }).click();
  const edit = page.getByRole('dialog', { name: `Edit ${PROTECTED_KEY}` });
  await edit.getByRole('switch', { name: /Replace the value/ }).click();
  await edit.getByLabel(/^Value/).fill(`${SEED_VALUE}-next`);
  await edit.getByRole('button', { name: 'Propose change' }).click();
  const propose = page.getByRole('dialog', { name: 'Propose change' });
  await propose.getByLabel(/^Description/).fill('Scheduled rotation');
  // Listed only when the owner may review here; the request is valid either way.
  const reviewer = propose.getByRole('checkbox').first();
  if (await reviewer.isVisible().catch(() => false)) await reviewer.check();
  await propose.getByRole('button', { name: 'Create change request' }).click();
  await page
    .getByRole('dialog', { name: 'Change request created' })
    .getByRole('link', { name: 'View request' })
    .click();
  await expect(page).toHaveURL(/\/change-requests\/[0-9a-f-]{36}$/);
  const changeRequest = new URL(page.url()).pathname;
  await page.context().close();
  return changeRequest;
}

/**
 * One workspace with something on every page: variables, a snapshot, a machine
 * identity, a pending change request, a failed rotation and the alert it raised.
 * Built through the UI, as a person would, so it needs no API access of its own.
 * `page` belongs to the owner and stays signed in.
 */
export async function seedWorld(browser: Browser, page: Page, label = 'world'): Promise<World> {
  const owner = newAccount(label);
  await signUpAndVerify(page, owner);
  const workspace = `/workspaces/${await completeOnboarding(page, 'Acme Platform')}`;
  const project = await createProject(page, workspace, 'Payments API');
  const environment = await openEnvironment(page, project, /^Development/);
  for (const key of [...SEED_KEYS, FAILING_KEY]) await addVariable(page, key);

  const snapshot = await takeSnapshot(page, environment);
  const machine = await createMachine(page, project, owner.password);
  const { lifecycle, rotation } = await failRotation(page, environment);
  const production = await openEnvironment(page, project, /^Production/);
  const changeRequest = await proposeChange(browser, page, workspace, project, production);
  // An environment without variables has its own page states.
  const emptyProject = await createProject(page, workspace, 'Marketing Site');

  return {
    owner,
    workspace,
    project,
    emptyProject,
    environment,
    production,
    snapshot,
    machine,
    changeRequest,
    lifecycle,
    rotation,
  };
}

/** Every main page a signed in person can open, as [name, path]. */
export function pagesOf(world: World): [string, string][] {
  const { workspace, project, environment } = world;
  return [
    ['10-dashboard', '/dashboard'],
    ['11-projects', '/projects'],
    ['12-workspaces', '/workspaces'],
    ['13-members', '/members'],
    ['14-notifications', '/notifications'],
    ['15-shares', '/shares'],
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
    ['31-security-encryption', `${workspace}/security/encryption`],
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
    ['65-snapshot', world.snapshot],
    ['66-machine', world.machine],
    ['67-change-request', world.changeRequest],
    ['68-lifecycle', world.lifecycle],
    ['69-rotation', world.rotation],
    ['70-empty-project', world.emptyProject],
    ['80-not-found', `${workspace}/projects/00000000-0000-7000-8000-000000000000`],
  ];
}
