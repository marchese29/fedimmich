import { Injectable } from '@nestjs/common';
import { Kysely } from 'kysely';
import { InjectKysely } from 'nestjs-kysely';
import { buildRemoteUri, isValidPeer } from 'src/fedimmich/uri.js';
import { DB } from 'src/schema/index.js';

type Tables = {
  fedimmich_shadow_user: { userId: string; instance: string; handle: string };
};

type FedimmichDB = Kysely<DB & Tables>;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const UNIQUE_VIOLATION = '23505';

export type ShadowUser = { userId: string; instance: string; handle: string };

export type ShadowUserInput = {
  instance: string;
  userId: string;
  handle: string;
  name: string;
  avatar?: { changedAt: Date; extension: string };
};

export class InvalidShadowUserError extends Error {}

export class ShadowUserConflictError extends Error {}

@Injectable()
export class ShadowUserRepository {
  private db: FedimmichDB;

  constructor(@InjectKysely() db: Kysely<DB>) {
    this.db = db.withTables<Tables>();
  }

  get(userId: string): Promise<ShadowUser | undefined> {
    return this.db.selectFrom('fedimmich_shadow_user').selectAll().where('userId', '=', userId).executeTakeFirst();
  }

  async isShadow(userId: string): Promise<boolean> {
    return (await this.get(userId)) !== undefined;
  }

  /** True when the user is a shadow user of an instance that is not in `trusted`. */
  async isIndirect(userId: string, trusted: string[]): Promise<boolean> {
    const shadow = await this.get(userId);
    return shadow !== undefined && !trusted.includes(shadow.instance);
  }

  async upsert(input: ShadowUserInput): Promise<void> {
    const profile = toProfile(input);
    try {
      await this.save(input, profile);
    } catch (error) {
      if ((error as { code?: string }).code !== UNIQUE_VIOLATION) {
        throw error;
      }
      // Another connection created the same user first, so this is now an update.
      await this.save(input, profile);
    }
  }

  private save(input: ShadowUserInput, profile: Profile): Promise<void> {
    const { instance, userId, handle, name } = input;
    return this.db.transaction().execute(async (trx) => {
      const user = await trx.selectFrom('user').select('id').where('id', '=', userId).forUpdate().executeTakeFirst();
      const shadow = await trx
        .selectFrom('fedimmich_shadow_user')
        .select('instance')
        .where('userId', '=', userId)
        .forUpdate()
        .executeTakeFirst();

      if (user && (!shadow || shadow.instance !== instance)) {
        throw new ShadowUserConflictError(`User ${userId} already exists and is not a user of ${instance}`);
      }

      if (user) {
        await trx
          .updateTable('user')
          .set({ email: `${handle}.invalid`, name, ...profile })
          .where('id', '=', userId)
          .execute();
        await trx.updateTable('fedimmich_shadow_user').set({ handle }).where('userId', '=', userId).execute();
        return;
      }

      const group = await trx.insertInto('cluster_group').defaultValues().returning('id').executeTakeFirstOrThrow();
      await trx
        .insertInto('user')
        .values({
          id: userId,
          email: `${handle}.invalid`,
          name,
          password: null,
          oauthId: null,
          pinCode: null,
          storageLabel: null,
          isAdmin: false,
          shouldChangePassword: false,
          clusterGroupId: group.id,
          ...profile,
        })
        .execute();
      await trx.insertInto('fedimmich_shadow_user').values({ userId, instance, handle }).execute();
    });
  }
}

type Profile = { profileImagePath: string; profileChangedAt: Date };

const invalid = (what: string): never => {
  throw new InvalidShadowUserError(`Invalid shadow user: bad ${what}`);
};

const toProfile = ({ instance, userId, handle, avatar }: ShadowUserInput): Profile => {
  if (!isValidPeer(instance)) {
    invalid('instance');
  }
  if (!UUID_RE.test(userId)) {
    invalid('user id');
  }
  const parts = handle.split('@');
  if (parts.length !== 2 || !parts[0] || parts[1] !== instance.replace(/:\d+$/, '')) {
    invalid('handle');
  }
  if (!avatar) {
    return { profileImagePath: '', profileChangedAt: new Date() };
  }
  return {
    profileImagePath: buildRemoteUri({
      kind: 'avatar',
      peer: instance,
      userId,
      file: `${avatar.changedAt.getTime()}.${avatar.extension}`,
    }),
    profileChangedAt: avatar.changedAt,
  };
};
