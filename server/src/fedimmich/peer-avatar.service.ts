import { Injectable } from '@nestjs/common';
import { CacheControl } from 'src/enum.js';
import { NoFileException } from 'src/fedimmich/federation-api.js';
import { ShadowUserRepository } from 'src/fedimmich/shadow-user.repository.js';
import { isRemote } from 'src/fedimmich/uri.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { UserRepository } from 'src/repositories/user.repository.js';
import { ImmichFileResponse } from 'src/utils/file.js';
import { mimeTypes } from 'src/utils/mime-types.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Finds the profile image of a local user. Every refusal is the same `NoFileException`. */
@Injectable()
export class PeerAvatarService {
  constructor(
    private userRepository: UserRepository,
    private shadowUserRepository: ShadowUserRepository,
    private logger: LoggingRepository,
  ) {
    this.logger.setContext(PeerAvatarService.name);
  }

  async getAvatar(peer: string, userId: string): Promise<ImmichFileResponse> {
    const refuse = (reason: string): never => {
      this.logger.warn(`Refused ${peer} the avatar of ${userId}: ${reason}`);
      throw new NoFileException();
    };

    if (!UUID_RE.test(userId)) {
      return refuse('not an ID');
    }
    const user = await this.userRepository.get(userId, { withDeleted: false });
    if (!user) {
      return refuse('no such user');
    }
    if (await this.shadowUserRepository.isShadow(userId)) {
      return refuse('not a user of this instance');
    }
    if (!user.profileImagePath) {
      return refuse('no profile image');
    }
    if (isRemote(user.profileImagePath)) {
      return refuse('the file is not on this instance');
    }
    const path = user.profileImagePath;
    return new ImmichFileResponse({ path, contentType: mimeTypes.lookup(path), cacheControl: CacheControl.None });
  }
}
