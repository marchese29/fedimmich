import { Injectable } from '@nestjs/common';
import { parseFedimmichSettings } from 'src/fedimmich/config.js';
import { LineHandler } from 'src/fedimmich/peer-sync-applier.js';
import { UserLine } from 'src/fedimmich/peer-sync-payload.js';
import { ShadowUserRepository } from 'src/fedimmich/shadow-user.repository.js';

/** `user` and `userDelete` lines, under the design's authority rule. */
@Injectable()
export class PeerUserHandlers {
  constructor(private shadowUsers: ShadowUserRepository) {}

  user: LineHandler<UserLine> = {
    apply: async (trx, peer, line) => {
      const { instanceName, trustedInstances } = parseFedimmichSettings();

      // This instance's own users are never shadowed.
      if (line.instance === instanceName) {
        return;
      }

      // A co-member of a trusted instance is kept up to date by that instance's own directory.
      const isPeersUser = line.instance === peer;
      if (
        !isPeersUser &&
        trustedInstances.includes(line.instance) &&
        (await this.shadowUsers.find(trx, line.instance, line.id))
      ) {
        return;
      }

      // Only the user's own instance sends an avatar it can serve.
      const avatar =
        isPeersUser && line.avatar
          ? { changedAt: new Date(line.avatar.changedAt), extension: line.avatar.extension }
          : undefined;
      await this.shadowUsers.upsert(trx, {
        instance: line.instance,
        remoteId: line.id,
        name: line.name,
        deletedAt: line.deletedAt ? new Date(line.deletedAt) : null,
        avatar,
      });
    },
  };

  userDelete: LineHandler<{ userId: string }> = {
    apply: async (trx, peer, { userId }) => {
      await this.shadowUsers.delete(trx, peer, userId);
    },
  };
}
