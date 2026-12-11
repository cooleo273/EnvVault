import Link from 'next/link';
import { Logo } from '@/components/brand/logo';

export default function AuthLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return (
    <div className="relative flex min-h-dvh flex-col items-center overflow-hidden px-4 py-12 sm:py-20">
      <div aria-hidden="true" className="hero-grid pointer-events-none absolute inset-0" />
      <div aria-hidden="true" className="hero-glow pointer-events-none absolute inset-0" />
      <Link href="/" className="focus-ring relative mb-8 rounded-md text-sm">
        <Logo />
      </Link>
      <main
        id="main-content"
        className="card-lit relative w-full max-w-sm animate-rise rounded-xl border bg-surface p-6 shadow-overlay sm:p-8"
      >
        {children}
      </main>
      <p className="relative mt-6 max-w-sm text-center text-xs text-muted-foreground">
        Accounts are secured by Neon Auth. EnvVault never stores your password.
      </p>
    </div>
  );
}
