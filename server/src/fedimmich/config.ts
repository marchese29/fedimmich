import { join } from 'node:path';
import z from 'zod';
import { isValidPeer } from 'src/fedimmich/uri.js';

const GIB = 1024 ** 3;

const trustedInstances = z
  .string()
  .default('')
  .transform((value) => [
    ...new Set(
      value
        .split(',')
        .map((entry) => entry.trim())
        .filter(Boolean),
    ),
  ])
  .superRefine((entries, ctx) => {
    for (const entry of entries) {
      if (!isValidPeer(entry)) {
        ctx.addIssue({ code: 'custom', message: `Invalid instance: ${entry}` });
      }
    }
  });

const EnvSchema = z.object({
  FEDIMMICH_REMOTE_CONTENT_CACHE_DIR: z.string().regex(/^\//, 'Must be an absolute path').optional(),
  FEDIMMICH_REMOTE_CONTENT_CACHE_MAX_SIZE_GIB: z.coerce.number().positive().default(10),
  FEDIMMICH_FAKE_PEER_DIR: z.string().regex(/^\//, 'Must be an absolute path').optional(),
  FEDIMMICH_TRUSTED_INSTANCES: trustedInstances,
  FEDIMMICH_INSTANCE_NAME: z.string().refine(isValidPeer, 'Must be host or host:port').optional(),
  FEDIMMICH_ALLOW_HTTP: z
    .enum(['true', 'false'])
    .default('false')
    .transform((value) => value === 'true'),
});

export type FedimmichSettings = {
  /** Absolute. Unset means the default, under the media location. */
  remoteContentCacheDir?: string;
  remoteContentCacheMaxBytes: number;
  /** Absolute. When set, remote files are read from this directory instead of a peer. */
  fakePeerDir?: string;
  /** Instances whose users are direct peers, as `host` or `host:port`. */
  trustedInstances: string[];
  /** This instance's name, as `host` or `host:port`. */
  instanceName?: string;
  /** Peers are reached over plain HTTP instead of HTTPS. */
  allowHttp: boolean;
};

const parse = (env: NodeJS.ProcessEnv): FedimmichSettings => {
  const result = EnvSchema.safeParse(env);
  if (!result.success) {
    const problems = result.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`);
    throw new Error(`Invalid fedimmich settings: ${problems.join('; ')}`);
  }

  const data = result.data;
  return {
    remoteContentCacheDir: data.FEDIMMICH_REMOTE_CONTENT_CACHE_DIR,
    remoteContentCacheMaxBytes: Math.floor(data.FEDIMMICH_REMOTE_CONTENT_CACHE_MAX_SIZE_GIB * GIB),
    fakePeerDir: data.FEDIMMICH_FAKE_PEER_DIR,
    trustedInstances: data.FEDIMMICH_TRUSTED_INSTANCES,
    instanceName: data.FEDIMMICH_INSTANCE_NAME,
    allowHttp: data.FEDIMMICH_ALLOW_HTTP,
  };
};

const ENV_NAMES = Object.keys(EnvSchema.shape) as (keyof typeof EnvSchema.shape)[];

let cached: { key: string; settings: FedimmichSettings } | undefined;

/** Parsed again only when one of the variables differs from the last parse. */
export const fedimmichSettings = (env: NodeJS.ProcessEnv = process.env): FedimmichSettings => {
  const key = JSON.stringify(ENV_NAMES.map((name) => env[name]));
  if (cached?.key !== key) {
    cached = { key, settings: parse(env) };
  }
  return cached.settings;
};

/** Whether `instance` is this instance. An unset name is no instance's name. */
export const isThisInstance = (instance: string, env: NodeJS.ProcessEnv = process.env): boolean =>
  instance === fedimmichSettings(env).instanceName;

export const thisInstanceName = (env: NodeJS.ProcessEnv = process.env): string => {
  const { instanceName } = fedimmichSettings(env);
  if (!instanceName) {
    throw new Error('This instance has no name');
  }
  return instanceName;
};

export const instanceOrigin = (settings: FedimmichSettings, instance: string): string =>
  `${settings.allowHttp ? 'http' : 'https'}://${instance}`;

export const resolveRemoteContentCacheDir = (settings: FedimmichSettings, mediaLocation: string): string =>
  settings.remoteContentCacheDir ?? join(mediaLocation, 'fedimmich-remote-content-cache');
