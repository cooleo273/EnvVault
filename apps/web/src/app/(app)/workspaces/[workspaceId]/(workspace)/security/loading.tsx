import { LoadingSkeleton } from '@/components/feedback/states';

export default function SecurityLoading() {
  return <LoadingSkeleton variant="table" rows={6} label="Loading security data…" />;
}
