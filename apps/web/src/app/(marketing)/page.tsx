import { getSessionUser } from '@/lib/auth/session';
import { HomeContent } from './home-content';

export default async function HomePage() {
  const user = await getSessionUser();
  return <HomeContent signedIn={user !== null} />;
}
