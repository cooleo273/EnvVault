import type { Metadata } from 'next';
import { LegalPage, type LegalSection } from '@/components/legal-page';

export const metadata: Metadata = {
  title: 'Privacy',
  description: 'What the EnvVault beta stores about you, where it is kept and who can read it.',
};

const SECTIONS: LegalSection[] = [
  {
    heading: 'What is stored',
    paragraphs: ['EnvVault stores only what it needs to work.'],
    points: [
      'Your account: name, email address and a hash of your password. The password itself is never stored.',
      'Your sign in sessions, with the IP address and browser they came from.',
      'What you create: workspaces, projects, environments, variable names, descriptions and settings.',
      'The values of your variables, encrypted before they are written to the database.',
      'An audit log of actions such as reveals, exports and changes, with the IP address and browser of each request.',
    ],
  },
  {
    heading: 'Who can read your values',
    paragraphs: [
      'Values are encrypted with a platform key that is kept outside the database. One person operates this service and holds that key. The application never shows your values to the operator, but someone holding both the key and the database is technically able to decrypt them.',
      'For that reason, treat this beta as a place to try EnvVault. Do not store secrets that protect real production systems.',
    ],
  },
  {
    heading: 'Where it is kept',
    paragraphs: [
      'The service runs on three providers, each of which processes data on its behalf.',
    ],
    points: [
      'Neon hosts the database and the sign in service, in the United States.',
      'Render runs the API.',
      'Vercel serves the web application.',
    ],
  },
  {
    heading: 'What is not done',
    paragraphs: [
      'There are no analytics scripts, advertising trackers or third party cookies. The only cookies keep you signed in. Your data is not sold or shared with anyone beyond the providers listed above.',
    ],
  },
  {
    heading: 'Email',
    paragraphs: [
      'Your email address is used to verify your account, to reset your password and to deliver invitations you are sent. There is no newsletter. A message sent through the contact page is delivered by Resend, an email service, and is used only to reply to you.',
    ],
  },
  {
    heading: 'Keeping and deleting',
    paragraphs: [
      'You can delete the variables you stored at any time. To have your whole account and its data deleted, ask through the contact page. Audit log entries are kept so that the history of a workspace cannot be rewritten.',
      'This is a beta with no guarantee of durability. The service may be reset or closed, and its data deleted with it.',
    ],
  },
  {
    heading: 'Changes',
    paragraphs: ['If this page changes, the date at the top changes with it.'],
  },
];

export default function PrivacyPage() {
  return (
    <LegalPage
      title="Privacy"
      updated="15 December 2026"
      intro="EnvVault is a free, non commercial beta run by one person. This page says in plain words what it keeps about you and who can see it."
      sections={SECTIONS}
    />
  );
}
