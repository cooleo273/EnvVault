import { z } from 'zod';

/** Bounds of the search route. */
export const SEARCH_LIMITS = { minQuery: 2, maxQuery: 100, maxPerKind: 20 } as const;

export const workspaceSearchQuerySchema = z
  .object({
    q: z.string().trim().min(SEARCH_LIMITS.minQuery).max(SEARCH_LIMITS.maxQuery),
    limit: z.coerce.number().int().min(1).max(SEARCH_LIMITS.maxPerKind).default(8),
  })
  .strict();
export type WorkspaceSearchQuery = z.input<typeof workspaceSearchQuerySchema>;

/*
 * Every hit schema is strict on purpose. A hit is a name and where it lives;
 * a field added by accident fails the parse instead of reaching a client.
 */
export const projectHitSchema = z.object({ projectId: z.uuid(), name: z.string() }).strict();

export const environmentHitSchema = z
  .object({
    environmentId: z.uuid(),
    name: z.string(),
    projectId: z.uuid(),
    projectName: z.string(),
    isProtected: z.boolean(),
  })
  .strict();

export const secretNameHitSchema = z
  .object({
    secretId: z.uuid(),
    key: z.string(),
    environmentId: z.uuid(),
    environmentName: z.string(),
    projectId: z.uuid(),
    projectName: z.string(),
    isProtected: z.boolean(),
  })
  .strict();
export type SecretNameHit = z.infer<typeof secretNameHitSchema>;

/** Names matching a search, limited to what the caller may already see. Never a value. */
export const workspaceSearchSchema = z
  .object({
    projects: z.array(projectHitSchema),
    environments: z.array(environmentHitSchema),
    secrets: z.array(secretNameHitSchema),
  })
  .strict();
export type WorkspaceSearch = z.infer<typeof workspaceSearchSchema>;
