import { Injectable } from '@nestjs/common';
import { Kysely } from 'kysely';
import { InjectKysely } from 'nestjs-kysely';
import { AlbumUserRole } from 'src/enum.js';
import { RemoteAlbumRepository } from 'src/fedimmich/remote-album.repository.js';
import { Resolver } from 'src/fedimmich/resolver.js';
import { ShadowUserRepository } from 'src/fedimmich/shadow-user.repository.js';
import { AlbumRepository } from 'src/repositories/album.repository.js';
import { EventRepository } from 'src/repositories/event.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { ResourceRepository } from 'src/repositories/resource.repository.js';
import { Resource } from 'src/resource-paths.js';
import { DB } from 'src/schema/index.js';

/** What a line asks for once its batch has committed. IDs are local. */
export type PeerEffect =
  | { type: 'invite'; albumId: string; userId: string; inviterId?: string }
  | { type: 'assets'; albumId: string }
  | { type: 'evict'; paths: string[] }
  /** `userIds` are local users whose membership is gone once the batch has committed. */
  | { type: 'albumChanged'; albumId: string; listChanged: boolean; userIds: string[] }
  | { type: 'albumDeleted'; albumId: string; userIds: string[] };

type EffectCollectors = { [T in PeerEffect['type']]: (effect: Extract<PeerEffect, { type: T }>) => void };

type AlbumRefresh = { deleted: boolean; listChanged: boolean; userIds: Set<string> };

/** Runs the effects of one pulled response. `finish` sends what is sent once per response. */
export type ResponseEffectRunner = { run(effects: PeerEffect[]): Promise<void>; finish(): Promise<void> };

export type PeerEffectRunnerLike = { forResponse(): ResponseEffectRunner };

export class NullPeerEffectRunner implements PeerEffectRunnerLike {
  forResponse(): ResponseEffectRunner {
    return { run: () => Promise.resolve(), finish: () => Promise.resolve() };
  }
}

/** Runs what handlers ask for once their batch has committed. */
@Injectable()
export class PeerEffectRunner implements PeerEffectRunnerLike {
  constructor(
    private albumRepository: AlbumRepository,
    private shadowUserRepository: ShadowUserRepository,
    private eventRepository: EventRepository,
    private resolver: Resolver,
    private logger: LoggingRepository,
    @InjectKysely() private db: Kysely<DB>,
    private remoteAlbumRepository: RemoteAlbumRepository,
    private resourceRepository: ResourceRepository,
  ) {
    this.logger.setContext(PeerEffectRunner.name);
  }

  forResponse(): ResponseEffectRunner {
    const invited = new Set<string>();
    const refreshes = new Map<string, AlbumRefresh>();
    const refreshOf = (albumId: string) => {
      let refresh = refreshes.get(albumId);
      if (!refresh) {
        refresh = { deleted: false, listChanged: false, userIds: new Set() };
        refreshes.set(albumId, refresh);
      }
      return refresh;
    };
    return {
      run: async (effects) => {
        const invites: Promise<void>[] = [];
        const albums = new Set<string>();
        const stalePaths: string[] = [];
        const collect: EffectCollectors = {
          invite: ({ albumId, userId, inviterId }) => {
            invited.add(`${albumId}/${userId}`);
            invites.push(this.logAndSkipErrors('raise a notification', () => this.invite(albumId, userId, inviterId)));
          },
          assets: ({ albumId }) => albums.add(albumId),
          evict: ({ paths }) => {
            stalePaths.push(...paths);
          },
          albumChanged: ({ albumId, listChanged, userIds }) => {
            const refresh = refreshOf(albumId);
            refresh.listChanged ||= listChanged;
            for (const userId of userIds) {
              refresh.userIds.add(userId);
            }
          },
          albumDeleted: ({ albumId, userIds }) => {
            const refresh = refreshOf(albumId);
            refresh.deleted = true;
            for (const userId of userIds) {
              refresh.userIds.add(userId);
            }
          },
        };
        for (const effect of effects) {
          (collect[effect.type] as (effect: PeerEffect) => void)(effect);
        }
        const updates = [...albums].map((albumId) =>
          this.logAndSkipErrors('raise a notification', () => this.assets(albumId, invited)),
        );
        await Promise.all([...invites, ...updates, this.evict(stalePaths)]);
      },
      finish: async () => {
        for (const [albumId, refresh] of refreshes) {
          await this.logAndSkipErrors('send a resource event', () => this.refresh(albumId, refresh));
        }
        refreshes.clear();
      },
    };
  }

  /** The batch is already committed, so a failure here is logged and the pull goes on. */
  private async logAndSkipErrors(what: string, mightFail: () => Promise<void>) {
    try {
      await mightFail();
    } catch (error) {
      this.logger.warn(`Could not ${what}: ${error instanceof Error ? error.message : error}`);
    }
  }

  /** One at a time, so the work in flight stays bounded to one batch. */
  private async evict(paths: string[]) {
    for (const path of paths) {
      await this.logAndSkipErrors(`evict ${path}`, () => this.resolver.evict(path));
    }
  }

  /** Names the inviter when they are a member of the album, otherwise the owner. */
  private async invite(id: string, userId: string, inviterId?: string) {
    const album = await this.albumRepository.getById(id);
    const sender =
      album?.albumUsers.find(({ user }) => inviterId && user.id === inviterId) ??
      album?.albumUsers.find(({ role }) => role === AlbumUserRole.Owner);
    if (sender) {
      await this.eventRepository.emit('AlbumInvite', { id, userId, senderName: sender.user.name });
    }
  }

  private async refresh(id: string, { deleted, listChanged, userIds }: AlbumRefresh) {
    if (deleted) {
      this.resourceRepository.send({
        userIds: [...userIds],
        changed: [Resource.albumStatistics()],
        deleted: [Resource.album({ id })],
      });
      return;
    }
    const memberIds = await this.remoteAlbumRepository.getLocalMemberIds(this.db, id);
    this.resourceRepository.send({
      userIds: [...userIds, ...memberIds],
      changed: [Resource.album({ id }), listChanged && Resource.albumStatistics()],
    });
  }

  private async assets(id: string, invited: Set<string>) {
    const album = await this.albumRepository.getById(id);
    const userIds = await this.shadowUserRepository.localIds(album?.albumUsers.map(({ user }) => user.id) ?? []);
    if (userIds.length === 0) {
      return;
    }
    const recipientIds = userIds.filter((userId) => !invited.has(`${id}/${userId}`));
    await this.eventRepository.emit('AlbumUpdate', { id, userIds, recipientIds });
  }
}
