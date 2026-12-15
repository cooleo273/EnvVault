import { resolve } from 'node:path';
import type { NextConfig } from 'next';
import { parsePublicEnv } from './src/env';
import { loadWebEnvFromRootFile } from './src/root-env';
import { buildSecurityHeaders } from './src/security-headers';

// Monorepo convenience: the web app reads its own keys from the root .env.
loadWebEnvFromRootFile(resolve(process.cwd(), '../../.env'));

// Fails the dev server / build early when configuration is invalid.
const env = parsePublicEnv(process.env);

const nextConfig: NextConfig = {
  // Separate build dir lets the e2e dev server run next to a developer's own `next dev`.
  distDir: process.env.NEXT_DIST_DIR ?? '.next',
  // Container images ship the traced standalone server (infrastructure/deployment).
  ...(process.env.NEXT_OUTPUT === 'standalone'
    ? { output: 'standalone' as const, outputFileTracingRoot: resolve(process.cwd(), '../..') }
    : {}),
  // The full stack e2e server moves the dev tools badge to the right: on narrow screens the
  // expanded badge (any dev notice) otherwise covers the left navigation drawer. Notices still show.
  ...(process.env.NEXT_DEV_INDICATOR_POSITION === 'bottom-right'
    ? { devIndicators: { position: 'bottom-right' as const } }
    : {}),
  reactStrictMode: true,
  poweredByHeader: false,
  // Development logs Server Function arguments by default, and secret
  // actions receive plaintext values (create, update, import, reveal).
  logging: { serverFunctions: false },
  // Phase 0 auth URLs. Query strings (e.g. reset tokens) are preserved.
  redirects() {
    return Promise.resolve([
      // Account settings index (an HTTP redirect, before any streaming).
      { source: '/settings', destination: '/settings/profile', permanent: false },
      { source: '/developers', destination: '/developers/api', permanent: false },
      ...[
        ['/auth/sign-in', '/login'],
        ['/auth/sign-up', '/signup'],
        ['/auth/forgot-password', '/forgot-password'],
        ['/auth/reset-password', '/reset-password'],
        ['/auth/verify-email', '/verify-email'],
      ].map(([source, destination]) => ({
        source: source ?? '',
        destination: destination ?? '',
        permanent: true,
      })),
    ]);
  },
  headers() {
    return Promise.resolve([
      {
        source: '/:path*',
        headers: buildSecurityHeaders({
          apiOrigin: env.NEXT_PUBLIC_API_URL,
          isDevelopment: process.env.NODE_ENV === 'development',
        }),
      },
    ]);
  },
};

export default nextConfig;
