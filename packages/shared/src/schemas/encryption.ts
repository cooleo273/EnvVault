import { z } from 'zod';
import { workspaceKeyProviderSchema } from './collaboration.js';

/** Error codes of the workspace encryption routes. */
export const ENCRYPTION_ERROR_CODES = {
  /** The proposed key provider could not be used: wrong settings, unreachable or refusing. */
  KEY_PROVIDER_CHECK_FAILED: 'KEY_PROVIDER_CHECK_FAILED',
} as const;

const NAME = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const PEM = /^-----BEGIN CERTIFICATE-----[A-Za-z0-9+/=\s]+-----END CERTIFICATE-----\s*$/;

/**
 * Settings for a customer's own Vault or OpenBao Transit key. `secretId` and
 * `token` are credentials: they go inward only, are stored encrypted, and no
 * response carries them.
 */
export const vaultTransitSettingsSchema = z
  .object({
    address: z
      .url({ protocol: /^https$/, error: 'Use an https address' })
      .max(500)
      .refine((value) => {
        const url = new URL(value);
        return url.username === '' && url.password === '' && url.search === '' && url.hash === '';
      }, 'Give the address only, without credentials, a query or a fragment')
      .transform((value) => new URL(value).origin),
    mount: z.string().regex(NAME, 'Use letters, digits, underscores and dashes').default('transit'),
    keyName: z.string().regex(NAME, 'Use letters, digits, underscores and dashes'),
    namespace: z.string().trim().min(1).max(200).optional(),
    /** One CA certificate in PEM form: the only trust anchor for this workspace's connection. */
    caCertificate: z
      .string()
      .max(16_384)
      .regex(PEM, 'Paste one certificate in PEM form')
      .optional(),
    approleMount: z.string().regex(NAME).default('approle'),
    roleId: z.string().trim().min(1).max(200).optional(),
    secretId: z.string().min(1).max(1_000).optional(),
    token: z.string().min(1).max(1_000).optional(),
  })
  .strict()
  .superRefine((settings, ctx) => {
    const approle = settings.roleId !== undefined || settings.secretId !== undefined;
    if (approle && settings.token !== undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['token'],
        message: 'Use AppRole or a token, not both',
      });
    }
    if (approle && (settings.roleId === undefined || settings.secretId === undefined)) {
      ctx.addIssue({
        code: 'custom',
        path: [settings.roleId === undefined ? 'roleId' : 'secretId'],
        message: 'AppRole needs a role id and a secret id',
      });
    }
    if (!approle && settings.token === undefined) {
      ctx.addIssue({ code: 'custom', path: ['roleId'], message: 'Give AppRole ids or a token' });
    }
  });
export type VaultTransitSettings = z.input<typeof vaultTransitSettingsSchema>;

/** What of a key configuration may be read back. Never a credential. */
export const publicKeySettingsSchema = z.record(
  z.string(),
  z.union([z.string(), z.number(), z.boolean(), z.null()]),
);

const timestamp = z.iso.datetime();

export const workspaceEncryptionSchema = z.object({
  /** Whether values in this workspace are encrypted at all, and how. */
  mode: z.enum(['disabled', 'keyring', 'workspace_keys']),
  provider: workspaceKeyProviderSchema,
  settings: publicKeySettingsSchema,
  /** From the last use or check of the provider. */
  status: z.enum(['ACTIVE', 'UNREACHABLE', 'DENIED']),
  lastCheckedAt: timestamp.nullable(),
  lastErrorCode: z.string().nullable(),
  /** Versions of this workspace's key that are still in use. */
  keyVersions: z.number().int(),
  activeKeyVersion: z.number().int().nullable(),
  /** Stored envelopes still wrapped by an older version of the workspace key. */
  envelopesToRewrap: z.number().int(),
  /** While set, the wrappings under the previous provider are still kept. */
  previousWrappingExpiresAt: timestamp.nullable(),
  /** A key change that is waiting or running, if any. */
  openChangeRequestId: z.uuid().nullable(),
  can: z.object({ manage: z.boolean() }),
});
export type WorkspaceEncryption = z.infer<typeof workspaceEncryptionSchema>;

export const workspaceKeyProviderOptionSchema = z.object({
  provider: workspaceKeyProviderSchema,
  name: z.string(),
  description: z.string(),
  available: z.boolean(),
  unavailableReason: z.string().nullable(),
  current: z.boolean(),
});
export const workspaceKeyProviderOptionsSchema = z.object({
  items: z.array(workspaceKeyProviderOptionSchema),
});
export type WorkspaceKeyProviderOptions = z.infer<typeof workspaceKeyProviderOptionsSchema>;

export const checkKeyProviderInputSchema = z
  .object({ provider: z.literal('VAULT_TRANSIT'), settings: z.record(z.string(), z.unknown()) })
  .strict();
export type CheckKeyProviderInput = z.input<typeof checkKeyProviderInputSchema>;

/** The result of trying a provider without saving anything. A category, never the provider's words. */
export const keyProviderCheckSchema = z.object({
  ok: z.boolean(),
  reason: z.enum(['SETTINGS', 'UNREACHABLE', 'ACCESS_DENIED']).nullable(),
  message: z.string(),
});
export type KeyProviderCheck = z.infer<typeof keyProviderCheckSchema>;

export const rotateWorkspaceKeyResultSchema = z.object({
  activeKeyVersion: z.number().int(),
  rewrapped: z.number().int(),
  remaining: z.number().int(),
});
export type RotateWorkspaceKeyResult = z.infer<typeof rotateWorkspaceKeyResultSchema>;
