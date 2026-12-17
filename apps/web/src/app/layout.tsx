import { GeistMono } from 'geist/font/mono';
import { GeistSans } from 'geist/font/sans';
import type { Metadata, Viewport } from 'next';
import { Toaster } from '@/components/feedback/toast';
import { SidebarScript } from '@/components/preferences/sidebar-script';
import { ThemeProvider } from '@/components/theme/theme';
import { THEME_COLORS } from '@/design/tokens';
import './globals.css';

export const metadata: Metadata = {
  title: {
    default: 'EnvVault: secrets and environment management',
    template: '%s · EnvVault',
  },
  description:
    'EnvVault is a centralized platform for managing environment variables and secrets across projects, environments and teams.',
};

export const viewport: Viewport = {
  themeColor: [
    { media: '(prefers-color-scheme: light)', color: THEME_COLORS.light },
    { media: '(prefers-color-scheme: dark)', color: THEME_COLORS.dark },
  ],
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    // next-themes sets the theme class on <html> before hydration.
    <html
      lang="en"
      className={`${GeistSans.variable} ${GeistMono.variable}`}
      suppressHydrationWarning
    >
      {/* Browser extensions (for example ColorZilla) add attributes to <body> before hydration. */}
      <body suppressHydrationWarning>
        <SidebarScript />
        <ThemeProvider>
          {children}
          <Toaster />
        </ThemeProvider>
      </body>
    </html>
  );
}
