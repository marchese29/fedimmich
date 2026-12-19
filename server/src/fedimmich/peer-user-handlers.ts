import { Injectable } from '@nestjs/common';
import { parseFedimmichSettings } from 'src/fedimmich/config.js';
import { LineHandler, eachLine } from 'src/fedimmich/peer-sync-applier.js';
import { UserLine } from 'src/fedimmich/peer-sync-payload.js';
import { ShadowUserRepository } from 'src/fedimmich/shadow-user.repository.js';

/** `user` and `userDelete` lines, under the design's authority rule. */
@Injectable()
export class PeerUserHandlers {
  constructor(private shadowUserRepository: ShadowUserRepository) {}

  user: LineHandler<UserLine> = {
    apply: eachLine(async (trx, peer, line) => {
      const { instanceName, trustedInstances } = parseFedimmichSettings();

      // This instance's own users are never shadowed.
      if (line.instance === instanceName) {
        return;
      }

      const shadow = await this.shadowUserRepository.findForWrite(trx, line.instance, line.id);

      // A co-member of a trusted instance is kept up to date by that instance's own directory.
      const isPeersUser = line.instance === peer;
      if (!isPeersUser && trustedInstances.includes(line.instance) && shadow) {
        return;
      }

      // Only the user's own instance sends an avatar it can serve.
      const avatar =
        isPeersUser && line.avatar
          ? { changedAt: new Date(line.avatar.changedAt), extension: line.avatar.extension }
          : undefined;
      const input = {
        instance: line.instance,
        remoteId: line.id,
        name: line.name,
        deletedAt: line.deletedAt ? new Date(line.deletedAt) : null,
        avatar,
      };
      await (shadow
        ? this.shadowUserRepository.update(trx, shadow, input)
        : this.shadowUserRepository.create(trx, input));
    }),
  };

  userDelete: LineHandler<{ userId: string }> = {
    apply: eachLine(async (trx, peer, { userId }) => {
      await this.shadowUserRepository.delete(trx, peer, userId);
    }),
  };
}
