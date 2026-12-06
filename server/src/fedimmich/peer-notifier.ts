import { Injectable } from '@nestjs/common';
import { AlbumUserRole } from 'src/enum.js';
import { ShadowUserRepository } from 'src/fedimmich/shadow-user.repository.js';
import { AlbumRepository } from 'src/repositories/album.repository.js';
import { EventRepository } from 'src/repositories/event.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';

/** What a line changed for the users of this instance. IDs are local. */
export type PeerNotice = { type: 'invite'; albumId: string; userId: string } | { type: 'assets'; albumId: string };

/** Raises the notices of one pulled response. */
export type ResponseNotifier = { notify(notices: PeerNotice[]): Promise<void> };

export type PeerNotifierLike = { forResponse(): ResponseNotifier };

export class NullPeerNotifier implements PeerNotifierLike {
  forResponse(): ResponseNotifier {
    return { notify: () => Promise.resolve() };
  }
}

/** Raises Immich's album events for notices, after the batch that caused them has committed. */
@Injectable()
export class PeerNotifier implements PeerNotifierLike {
  constructor(
    private albumRepository: AlbumRepository,
    private shadowUsers: ShadowUserRepository,
    private eventRepository: EventRepository,
    private logger: LoggingRepository,
  ) {
    this.logger.setContext(PeerNotifier.name);
  }

  forResponse(): ResponseNotifier {
    const invited = new Set<string>();
    return {
      notify: async (notices) => {
        const invites: Promise<void>[] = [];
        const albums = new Set<string>();
        for (const notice of notices) {
          if (notice.type === 'invite') {
            invited.add(`${notice.albumId}/${notice.userId}`);
            invites.push(this.logAndSkipErrors(() => this.invite(notice.albumId, notice.userId)));
          } else {
            albums.add(notice.albumId);
          }
        }
        const updates = [...albums].map((albumId) => this.logAndSkipErrors(() => this.assets(albumId, invited)));
        await Promise.all([...invites, ...updates]);
      },
    };
  }

  /** The batch is already committed, so a failure here is logged and the pull goes on. */
  private async logAndSkipErrors(mightRaise: () => Promise<void>) {
    try {
      await mightRaise();
    } catch (error) {
      this.logger.warn(`Could not raise a notification: ${error instanceof Error ? error.message : error}`);
    }
  }

  private async invite(id: string, userId: string) {
    const album = await this.albumRepository.getById(id);
    const owner = album?.albumUsers.find(({ role }) => role === AlbumUserRole.Owner);
    if (owner) {
      await this.eventRepository.emit('AlbumInvite', { id, userId, senderName: owner.user.name });
    }
  }

  private async assets(id: string, invited: Set<string>) {
    const album = await this.albumRepository.getById(id);
    const userIds = await this.shadowUsers.localIds(album?.albumUsers.map(({ user }) => user.id) ?? []);
    if (userIds.length === 0) {
      return;
    }
    const recipientIds = userIds.filter((userId) => !invited.has(`${id}/${userId}`));
    await this.eventRepository.emit('AlbumUpdate', { id, userIds, recipientIds });
  }
}
