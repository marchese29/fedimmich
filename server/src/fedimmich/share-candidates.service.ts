import { Injectable } from '@nestjs/common';
import { AuthDto } from 'src/dtos/auth.dto.js';
import { UserResponseDto, mapUser } from 'src/dtos/user.dto.js';
import { Permission } from 'src/enum.js';
import { parseFedimmichSettings } from 'src/fedimmich/config.js';
import { BaseService } from 'src/services/base.service.js';

@Injectable()
export class ShareCandidatesService extends BaseService {
  async getForAlbum(auth: AuthDto, albumId: string): Promise<UserResponseDto[]> {
    await this.requireAccess({ auth, permission: Permission.AlbumShare, ids: [albumId] });

    const config = await this.getConfig({ withCache: false });

    let users;
    if (auth.user.isAdmin || config.server.publicUsers) {
      const local = await this.userRepository.getList({ withDeleted: false });
      const direct = await this.shadowUserRepository.getDirectUsers(parseFedimmichSettings().trustedInstances);
      users = [...local, ...direct];
    } else {
      const authUser = await this.userRepository.get(auth.user.id, {});
      users = authUser ? [authUser] : [];
    }

    return users.map((user) => mapUser(user));
  }
}
