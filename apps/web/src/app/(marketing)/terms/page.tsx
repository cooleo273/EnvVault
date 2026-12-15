import type { Metadata } from 'next';
import { LegalPage, type LegalSection } from '@/components/legal-page';

export const metadata: Metadata = {
  title: 'Terms',
  description: 'The terms for using the free EnvVault beta.',
};

const SECTIONS: LegalSection[] = [
  {
    heading: 'A beta, offered as it is',
    paragraphs: [
      'EnvVault is free and non commercial. It is provided as it is, without any warranty. There is no guarantee that it stays available, that it is free of faults, or that stored data is kept.',
      'The service runs on free hosting. It can be slow to wake after a quiet spell, and it may be reset, changed or closed at any time.',
    ],
  },
  {
    heading: 'What you should not store',
    paragraphs: [
      'Do not store secrets that protect real production systems, and keep your own copy of anything you could not afford to lose. The security of this service has not been reviewed by an independent party.',
    ],
  },
  {
    heading: 'Your account',
    paragraphs: [
      'Use a real email address that you control and keep your password to yourself. You are responsible for what happens under your account and for the people you invite to your workspaces.',
    ],
  },
  {
    heading: 'Acceptable use',
    paragraphs: ['When you use EnvVault, you agree not to:'],
    points: [
      'Try to reach data that belongs to another workspace.',
      'Overload, probe or disrupt the service.',
      'Store anything unlawful, or credentials that you have no right to hold.',
      'Use the invitation feature to send unwanted email.',
    ],
  },
  {
    heading: 'Your content',
    paragraphs: [
      'What you store stays yours. It is processed only to provide the service to you, as described on the privacy page.',
    ],
  },
  {
    heading: 'Suspension',
    paragraphs: ['An account that breaks these terms or puts the service at risk may be closed.'],
  },
  {
    heading: 'Liability',
    paragraphs: [
      'As far as the law allows, the operator is not liable for any loss that comes from using the service, including lost data and exposed secrets.',
    ],
  },
  {
    heading: 'Changes',
    paragraphs: [
      'These terms may change as the beta develops. The date at the top shows the latest version, and using the service after a change means that you accept it.',
    ],
  },
];

export default function TermsPage() {
  return (
    <LegalPage
      title="Terms"
      updated="15 December 2026"
      intro="These are the terms for the free EnvVault beta. They are short on purpose."
      sections={SECTIONS}
    />
  );
}
