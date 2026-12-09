import { LoadingSkeleton } from '@/components/feedback/states';

export default function ProjectLoading() {
  return <LoadingSkeleton variant="table" rows={5} label="Loading project" />;
}
