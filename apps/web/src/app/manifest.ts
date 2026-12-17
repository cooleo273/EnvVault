import type { MetadataRoute } from 'next';
import { THEME_COLORS } from '@/design/tokens';

export default function manifest(): MetadataRoute.Manifest {
  return {
    name: 'EnvVault',
    short_name: 'EnvVault',
    description: 'Secrets and environment management for every project, environment and team.',
    start_url: '/',
    display: 'browser',
    background_color: THEME_COLORS.light,
    theme_color: THEME_COLORS.light,
    icons: [
      { src: '/brand/icon-192.png', sizes: '192x192', type: 'image/png' },
      { src: '/brand/icon-512.png', sizes: '512x512', type: 'image/png' },
      {
        src: '/brand/icon-maskable-512.png',
        sizes: '512x512',
        type: 'image/png',
        purpose: 'maskable',
      },
    ],
  };
}
