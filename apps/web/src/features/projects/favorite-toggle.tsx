'use client';

import { Star } from 'lucide-react';
import { useState, useTransition } from 'react';
import { notify } from '@/components/feedback/toast';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { setFavoriteAction } from './actions';

export function FavoriteToggle({
  workspaceId,
  projectId,
  name,
  initial,
}: {
  workspaceId: string;
  projectId: string;
  name: string;
  initial: boolean;
}) {
  const [favorite, setFavorite] = useState(initial);
  const [pending, startTransition] = useTransition();
  return (
    <Button
      variant="outline"
      size="sm"
      disabled={pending}
      aria-pressed={favorite}
      // The visible word leads the name, and the pressed state says whether it is on.
      aria-label={`Favorite ${name}`}
      onClick={() => {
        const next = !favorite;
        setFavorite(next);
        startTransition(async () => {
          const result = await setFavoriteAction(workspaceId, projectId, next);
          if (!result.ok) {
            setFavorite(!next);
            notify.error(result.message);
          }
        });
      }}
    >
      <Star aria-hidden="true" className={cn(favorite && 'fill-favorite text-favorite')} />
      <span className="hidden sm:inline">Favorite</span>
    </Button>
  );
}
