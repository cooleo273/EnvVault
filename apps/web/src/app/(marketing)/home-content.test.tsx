import { render, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { HomeContent } from './home-content';

describe('HomeContent', () => {
  it('renders a single top-level heading', () => {
    render(<HomeContent />);
    expect(screen.getAllByRole('heading', { level: 1 })).toHaveLength(1);
  });

  it('labels each section with a heading', () => {
    render(<HomeContent />);
    for (const name of [
      'Everything configuration needs, in one place',
      'Security by design',
      'Fits the way you already ship',
      'Stop passing secrets around',
    ]) {
      expect(screen.getByRole('region', { name })).toBeInTheDocument();
    }
  });

  it('lists the key hierarchy from the root key down to the value', () => {
    render(<HomeContent />);
    const chain = within(screen.getByRole('list', { name: 'Key hierarchy' })).getAllByRole(
      'listitem',
    );
    expect(chain.map((item) => item.querySelector('p')?.textContent)).toEqual([
      'Root key',
      'Workspace key',
      'Data key',
      'Secret value',
    ]);
  });

  it('sends a visitor to sign up and to sign in', () => {
    render(<HomeContent />);
    expect(screen.getByRole('link', { name: 'Get started' })).toHaveAttribute('href', '/signup');
    expect(screen.getByRole('link', { name: 'Sign in' })).toHaveAttribute('href', '/login');
  });

  it('offers the dashboard, and neither sign up nor sign in, to someone signed in', () => {
    render(<HomeContent signedIn />);
    for (const link of screen.getAllByRole('link', { name: 'Open dashboard' })) {
      expect(link).toHaveAttribute('href', '/dashboard');
    }
    expect(screen.queryByRole('link', { name: 'Get started' })).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: 'Sign in' })).not.toBeInTheDocument();
  });

  it('shows no secret value and no field to type one into', () => {
    render(<HomeContent />);
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    expect(screen.queryByLabelText(/password/i)).not.toBeInTheDocument();
    expect(screen.getAllByLabelText('Hidden secret value')).toHaveLength(3);
  });
});
