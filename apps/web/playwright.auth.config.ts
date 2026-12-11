import { randomBytes } from 'node:crypto';
import { defineConfig, devices } from '@playwright/test';

/**
 * Full-stack end-to-end tests: browser → Next.js (official Neon Auth SDK)
 * → Neon Auth stand-in (real Better Auth, configured like Neon) and
 * → EnvVault API (verifies Neon-style JWTs, authorizes against PostgreSQL).
 *
 * Requires E2E_DATABASE_URL pointing at a disposable database whose name
 * contains "test". e2e-auth/support/reset-db.mjs resets it before the API
 * starts. Uses `next dev` because production builds correctly refuse
 * non-https auth URLs.
 */
const WEB_PORT = 3200;
const API_PORT = 4100;
const STANDIN_PORT = 4410;
const VERCEL_STANDIN_PORT = 4420;

const webOrigin = `http://localhost:${String(WEB_PORT)}`;
const authBaseUrl = `http://localhost:${String(STANDIN_PORT)}/neondb/auth`;
const databaseUrl = process.env.E2E_DATABASE_URL ?? '';

/**
 * Throwaway development keyring (format of @envvault/crypto's local
 * provider) so the API encrypts real values during the run. It exists only in
 * this process's environment and protects synthetic test values only.
 */
const e2eKeyring = Buffer.from(
  JSON.stringify({
    format: 'envvault.local-keyring',
    formatVersion: 1,
    usage: 'development',
    keyId: `local-${randomBytes(16).toString('hex')}`,
    activeVersion: 1,
    versions: [
      {
        version: 1,
        status: 'active',
        createdAt: new Date().toISOString(),
        key: randomBytes(32).toString('base64'),
      },
    ],
  }),
).toString('base64');

export default defineConfig({
  testDir: './e2e-auth',
  fullyParallel: false,
  workers: 1,
  forbidOnly: !!process.env.CI,
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? 'github' : 'list',
  timeout: 60_000,
  // next dev compiles each route on first visit; allow for it in assertions.
  expect: { timeout: 15_000 },
  // One folder, one file per page and theme: the names say what changed in a review.
  snapshotPathTemplate: '{testDir}/__screenshots__/{arg}{ext}',
  use: {
    baseURL: webOrigin,
    trace: 'retain-on-failure',
  },
  projects: [
    // Compiles the first routes before any timed assertion (see warmup.setup.ts).
    { name: 'warmup', testMatch: /warmup\.setup\.ts/ },
    { name: 'setup', testMatch: /auth\.setup\.ts/, dependencies: ['warmup'] },
    {
      name: 'auth-flows',
      // These specs sign up their own users; they need the setup project only for the
      // routes it compiles, which a run of a single spec would otherwise skip.
      dependencies: ['setup'],
      testMatch:
        /(auth-flows|collaboration|secrets|secret-transfers|environment-intelligence|machines|developers|github-actions|vercel|approvals|lifecycle|navigation|every-page)\.spec\.ts/,
      use: { ...devices['Desktop Chrome'] },
    },
    // Compared with baselines made on the CI runner, so only where asked for (see screenshots.visual.ts).
    ...(process.env.SCREENSHOTS === '1'
      ? [
          {
            name: 'screenshots',
            dependencies: ['setup'],
            testMatch: /screenshots\.visual\.ts/,
            use: { ...devices['Desktop Chrome'] },
          },
        ]
      : []),
    // Screenshots for a design review, only when asked for (see ui-audit.capture.ts).
    ...(process.env.UI_AUDIT === '1'
      ? [
          {
            name: 'ui-audit',
            dependencies: ['setup'],
            testMatch: /ui-audit\.capture\.ts/,
            use: { ...devices['Desktop Chrome'] },
          },
        ]
      : []),
    {
      name: 'authenticated',
      testMatch: /(app-shell|workspaces|projects)\.spec\.ts/,
      dependencies: ['setup'],
      use: { ...devices['Desktop Chrome'], storageState: 'e2e-auth/.auth/user.json' },
    },
  ],
  webServer: [
    {
      command: 'node e2e/support/neon-auth-standin.mjs',
      url: `http://localhost:${String(STANDIN_PORT)}/__test/health`,
      env: { STANDIN_PORT: String(STANDIN_PORT), STANDIN_TRUSTED_ORIGINS: webOrigin },
      reuseExistingServer: false,
      timeout: 60_000,
    },
    {
      // EnvVault's Vercel calls go here, never to the real Vercel.
      command: 'node e2e/support/vercel-standin.mjs',
      url: `http://localhost:${String(VERCEL_STANDIN_PORT)}/__test/health`,
      env: { VERCEL_STANDIN_PORT: String(VERCEL_STANDIN_PORT) },
      reuseExistingServer: false,
      timeout: 60_000,
    },
    {
      command: 'node ../web/e2e-auth/support/reset-db.mjs && node dist/main.js',
      cwd: '../api',
      stdout: 'pipe',
      url: `http://localhost:${String(API_PORT)}/api/v1/health`,
      env: {
        NODE_ENV: 'test',
        LOG_LEVEL: 'warn',
        API_HOST: 'localhost',
        API_PORT: String(API_PORT),
        DATABASE_URL: databaseUrl,
        CORS_ORIGINS: webOrigin,
        NEON_AUTH_BASE_URL: authBaseUrl,
        AUTH_TRUSTED_ORIGIN: webOrigin,
        RATE_LIMIT_MAX: '10000',
        // The page sweeps open dozens of pages a minute as one person, far past what anyone does by hand.
        RATE_LIMIT_USER_MAX: '10000',
        ENCRYPTION_PROVIDER: 'local',
        ENCRYPTION_LOCAL_KEYRING: e2eKeyring,
        VERCEL_API_URL: `http://localhost:${String(VERCEL_STANDIN_PORT)}`,
        // Rotations are picked up by a polling worker; the default wait is too long for a spec.
        LIFECYCLE_WORKER_POLL_SECONDS: '1',
      },
      reuseExistingServer: false,
      timeout: 60_000,
    },
    {
      command: `pnpm exec next dev --port ${String(WEB_PORT)}`,
      url: webOrigin,
      env: {
        NEON_AUTH_BASE_URL: authBaseUrl,
        // Test-only value; real environments use `openssl rand -base64 32`.
        NEON_AUTH_COOKIE_SECRET: 'e2e-only-cookie-secret-0123456789abcdef',
        APP_BASE_URL: webOrigin,
        API_INTERNAL_URL: `http://localhost:${String(API_PORT)}`,
        NEXT_PUBLIC_API_URL: `http://localhost:${String(API_PORT)}`,
        // Own build dir so a developer's `pnpm dev` can keep running.
        NEXT_DIST_DIR: '.next-e2e',
        // Keeps the dev tools badge off the mobile drawer (see next.config.ts).
        NEXT_DEV_INDICATOR_POSITION: 'bottom-right',
      },
      reuseExistingServer: false,
      timeout: 180_000,
    },
  ],
});
