import { LoadingSkeleton } from '@/components/feedback/states';

export default function AuthLoading() {
  return <LoadingSkeleton variant="text" rows={4} label="Loading" />;
}
