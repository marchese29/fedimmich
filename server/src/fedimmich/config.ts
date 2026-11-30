import { join } from 'node:path';
import z from 'zod';

const GIB = 1024 ** 3;

const EnvSchema = z.object({
  FEDIMMICH_REMOTE_CONTENT_CACHE_DIR: z
    .string()
    .regex(/^\//, 'Must be an absolute path')
    .optional(),
  FEDIMMICH_REMOTE_CONTENT_CACHE_MAX_SIZE_GIB: z.coerce.number().positive().default(10),
  FEDIMMICH_REMOTE_CONTENT_DOWNLOAD_TIMEOUT_SECONDS: z.coerce.number().int().positive().default(60),
});

export type FedimmichSettings = {
  /** Absolute. Unset means the default, under the media location. */
  remoteContentCacheDir?: string;
  remoteContentCacheMaxBytes: number;
  remoteContentDownloadTimeoutMs: number;
};

export const parseFedimmichSettings = (env: NodeJS.ProcessEnv = process.env): FedimmichSettings => {
  const result = EnvSchema.safeParse(env);
  if (!result.success) {
    const problems = result.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`);
    throw new Error(`Invalid fedimmich settings: ${problems.join('; ')}`);
  }

  const data = result.data;
  return {
    remoteContentCacheDir: data.FEDIMMICH_REMOTE_CONTENT_CACHE_DIR,
    remoteContentCacheMaxBytes: Math.floor(data.FEDIMMICH_REMOTE_CONTENT_CACHE_MAX_SIZE_GIB * GIB),
    remoteContentDownloadTimeoutMs: data.FEDIMMICH_REMOTE_CONTENT_DOWNLOAD_TIMEOUT_SECONDS * 1000,
  };
};

export const resolveRemoteContentCacheDir = (settings: FedimmichSettings, mediaLocation: string): string =>
  settings.remoteContentCacheDir ?? join(mediaLocation, 'fedimmich-remote-content-cache');
