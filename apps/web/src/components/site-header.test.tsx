import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { SiteHeader } from './site-header';

describe('SiteHeader', () => {
  it('provides a skip link targeting the main content', () => {
    render(<SiteHeader />);
    expect(screen.getByRole('link', { name: 'Skip to main content' })).toHaveAttribute(
      'href',
      '#main-content',
    );
  });

  it('renders labelled primary navigation', () => {
    render(<SiteHeader />);
    expect(screen.getByRole('navigation', { name: 'Primary' })).toBeInTheDocument();
    // Absolute anchors, so the links also work from pages other than the landing page.
    expect(screen.getByRole('link', { name: 'Security' })).toHaveAttribute('href', '/#security');
    expect(screen.getByRole('link', { name: 'API' })).toHaveAttribute('href', '/developers/api');
  });

  it('offers the dashboard instead to someone signed in', () => {
    render(<SiteHeader signedIn />);
    expect(screen.getByRole('link', { name: 'Dashboard' })).toHaveAttribute('href', '/dashboard');
    expect(screen.queryByRole('link', { name: 'Sign in' })).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Get started' })).not.toBeInTheDocument();
  });

  it('offers sign in and sign up', () => {
    render(<SiteHeader />);
    expect(screen.getByRole('link', { name: 'Sign in' })).toHaveAttribute('href', '/login');
    expect(screen.getByRole('link', { name: 'Get started' })).toHaveAttribute('href', '/signup');
  });
});
