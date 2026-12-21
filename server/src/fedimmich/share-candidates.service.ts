import { Inject, Injectable } from '@nestjs/common';
import { AuthDto } from 'src/dtos/auth.dto.js';
import { UserResponseDto, mapUser } from 'src/dtos/user.dto.js';
import { Permission } from 'src/enum.js';
import { AlbumWriteRouter } from 'src/fedimmich/album-write-router.js';
import { fedimmichSettings } from 'src/fedimmich/config.js';
import { BaseService } from 'src/services/base.service.js';

@Injectable()
export class ShareCandidatesService extends BaseService {
  @Inject(AlbumWriteRouter) private albumWriteRouter!: AlbumWriteRouter;

  async getForAlbum(auth: AuthDto, albumId: string): Promise<UserResponseDto[]> {
    await this.requireAccess({ auth, permission: Permission.AlbumShare, ids: [albumId] });

    const config = await this.getConfig({ withCache: false });

    let users;
    if (auth.user.isAdmin || config.server.publicUsers) {
      const local = await this.userRepository.getList({ withDeleted: false });
      const direct = await this.shadowUserRepository.getDirectUsers(await this.offeredInstances(albumId));
      users = [...local, ...direct];
    } else {
      const authUser = await this.userRepository.get(auth.user.id, {});
      users = authUser ? [authUser] : [];
    }

    return users.map((user) => mapUser(user));
  }

  /** The trusted instances whose users the album's home accepts as members. */
  private async offeredInstances(albumId: string): Promise<string[]> {
    const home = await this.albumWriteRouter.homeOf(albumId);
    const { trustedInstances } = fedimmichSettings();
    if (!home) {
      return trustedInstances;
    }
    const { instances } = await this.albumWriteRouter.read(home, (peer) => peer.trustedInstances(), { instances: [] });
    const accepted = new Set([home.instance, ...instances]);
    return trustedInstances.filter((instance) => accepted.has(instance));
  }
}
