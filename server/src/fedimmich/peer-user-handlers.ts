import { Injectable } from '@nestjs/common';
import { parseFedimmichSettings } from 'src/fedimmich/config.js';
import { LineHandler } from 'src/fedimmich/peer-sync-applier.js';
import { UserLine } from 'src/fedimmich/peer-sync-payload.js';
import { ShadowUserConflictError, ShadowUserRepository } from 'src/fedimmich/shadow-user.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';

/** `user` and `userDelete` lines, under the design's authority rule. */
@Injectable()
export class PeerUserHandlers {
  constructor(
    private shadowUsers: ShadowUserRepository,
    private logger: LoggingRepository,
  ) {
    this.logger.setContext(PeerUserHandlers.name);
  }

  user: LineHandler<UserLine> = {
    apply: async (trx, peer, line) => {
      const { instanceName, trustedInstances } = parseFedimmichSettings();
      if (line.instance === instanceName) {
        return;
      }

      const own = line.instance === peer;
      if (!own && trustedInstances.includes(line.instance)) {
        const shadow = await this.shadowUsers.get(line.id, trx);
        if (shadow?.instance === line.instance) {
          return;
        }
      }

      const input = {
        instance: line.instance,
        userId: line.id,
        name: line.name,
        deletedAt: line.deletedAt ? new Date(line.deletedAt) : null,
        avatar:
          own && line.avatar
            ? { changedAt: new Date(line.avatar.changedAt), extension: line.avatar.extension }
            : undefined,
      };
      try {
        await this.shadowUsers.upsert(input, trx);
      } catch (error) {
        if (!(error instanceof ShadowUserConflictError)) {
          throw error;
        }
        this.logger.warn(`Skipped a user line from ${peer}: ${error.message}`);
      }
    },
  };

  userDelete: LineHandler<{ userId: string }> = {
    apply: async (trx, peer, { userId }) => {
      await this.shadowUsers.delete(userId, peer, trx);
    },
  };
}
