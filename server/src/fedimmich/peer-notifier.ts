import { Injectable } from '@nestjs/common';
import { Kysely } from 'kysely';
import { InjectKysely } from 'nestjs-kysely';
import { AlbumUserRole } from 'src/enum.js';
import { notShadow } from 'src/fedimmich/not-shadow.js';
import { EventRepository } from 'src/repositories/event.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { DB } from 'src/schema/index.js';

/** What a line changed for the users of this instance. IDs are local. */
export type PeerNotice = { type: 'invite'; albumId: string; userId: string } | { type: 'assets'; albumId: string };

/** Notices of one pulled response. */
export type PeerNoticeSession = { notify(notices: PeerNotice[]): Promise<void> };

export type PeerNotifierLike = { begin(): PeerNoticeSession };

/** Raises Immich's album events for notices, after the batch that caused them has committed. */
@Injectable()
export class PeerNotifier implements PeerNotifierLike {
  constructor(
    @InjectKysely() private db: Kysely<DB>,
    private eventRepository: EventRepository,
    private logger: LoggingRepository,
  ) {
    this.logger.setContext(PeerNotifier.name);
  }

  begin(): PeerNoticeSession {
    const invited = new Set<string>();
    return {
      notify: async (notices) => {
        const albums = new Set<string>();
        for (const notice of notices) {
          if (notice.type === 'invite') {
            invited.add(`${notice.albumId}/${notice.userId}`);
          } else {
            albums.add(notice.albumId);
          }
        }
        for (const notice of notices) {
          if (notice.type === 'invite') {
            await this.guarded(() => this.invite(notice.albumId, notice.userId));
          }
        }
        for (const albumId of albums) {
          await this.guarded(() => this.assets(albumId, invited));
        }
      },
    };
  }

  /** The batch is already committed, so a failure here is logged and the pull goes on. */
  private async guarded(raise: () => Promise<void>) {
    try {
      await raise();
    } catch (error) {
      this.logger.warn(`Could not raise a notification: ${error instanceof Error ? error.message : error}`);
    }
  }

  private async invite(id: string, userId: string) {
    const owner = await this.db
      .selectFrom('album_user')
      .innerJoin('user', 'user.id', 'album_user.userId')
      .select('user.name')
      .where('album_user.albumId', '=', id)
      .where('album_user.role', '=', AlbumUserRole.Owner)
      .executeTakeFirst();
    if (owner) {
      await this.eventRepository.emit('AlbumInvite', { id, userId, senderName: owner.name });
    }
  }

  private async assets(id: string, invited: Set<string>) {
    const members = await this.db
      .selectFrom('album_user')
      .innerJoin('user', 'user.id', 'album_user.userId')
      .select('user.id')
      .where('album_user.albumId', '=', id)
      .where(notShadow())
      .execute();
    const userIds = members.map(({ id }) => id);
    if (userIds.length === 0) {
      return;
    }
    const recipientIds = userIds.filter((userId) => !invited.has(`${id}/${userId}`));
    await this.eventRepository.emit('AlbumUpdate', { id, userIds, recipientIds });
  }
}
