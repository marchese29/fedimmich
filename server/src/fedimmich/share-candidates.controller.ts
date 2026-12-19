import { Controller, Get, Param } from '@nestjs/common';
import { ApiTags } from '@nestjs/swagger';
import { Endpoint, HistoryBuilder } from 'src/decorators.js';
import type { AuthDto } from 'src/dtos/auth.dto.js';
import { UserResponseDto } from 'src/dtos/user.dto.js';
import { ApiTag, Permission } from 'src/enum.js';
import { ShareCandidatesService } from 'src/fedimmich/share-candidates.service.js';
import { Auth, Authenticated } from 'src/middleware/auth.guard.js';
import { UUIDParamDto } from 'src/validation.js';

@ApiTags(ApiTag.Albums)
@Controller('albums')
export class ShareCandidatesController {
  constructor(private shareCandidatesService: ShareCandidatesService) {}

  @Get(':id/share-candidates')
  @Authenticated({ permission: Permission.UserRead })
  @Endpoint({
    summary: 'List users an album can be shared with',
    description:
      'Retrieve the users the authenticated user can add to the album: local users and shadow users of trusted instances.',
    history: new HistoryBuilder().added('v3').stable('v3'),
  })
  getAlbumShareCandidates(@Auth() auth: AuthDto, @Param() { id }: UUIDParamDto): Promise<UserResponseDto[]> {
    return this.shareCandidatesService.getForAlbum(auth, id);
  }
}
