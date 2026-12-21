import {
  All,
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  HttpStatus,
  Next,
  NotFoundException,
  Param,
  Patch,
  Post,
  Res,
} from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import type { NextFunction, Response } from 'express';
import { fedimmichSettings } from 'src/fedimmich/config.js';
import { NoFileException, UnsupportedVersionException } from 'src/fedimmich/federation-api.js';
import { FederationRoute, Peer } from 'src/fedimmich/federation.guard.js';
import { GrantRoute, Granted, type GrantedAccess } from 'src/fedimmich/grant.guard.js';
import { GrantRequestDto } from 'src/fedimmich/grant.js';
import { GrantService } from 'src/fedimmich/grant.service.js';
import {
  ActivityCreateDto,
  ActivityDeleteDto,
  ActivitySearchDto,
  ActivityStatisticsDto,
} from 'src/fedimmich/peer-activity.js';
import { PeerActivityService } from 'src/fedimmich/peer-activity.service.js';
import { PeerAssetFileService } from 'src/fedimmich/peer-asset-file.service.js';
import { PeerAvatarService } from 'src/fedimmich/peer-avatar.service.js';
import type { TrustedInstancesAnswer } from 'src/fedimmich/peer-client.js';
import { SyncRequestDto } from 'src/fedimmich/peer-sync-payload.js';
import { PeerSyncService } from 'src/fedimmich/peer-sync.service.js';
import {
  AlbumAssetsAddDto,
  AlbumAssetsRemoveDto,
  AlbumMemberRemoveDto,
  AlbumMemberUpdateDto,
  AlbumMembersAddDto,
  AlbumWriteDto,
} from 'src/fedimmich/peer-write.js';
import { PeerWriteService } from 'src/fedimmich/peer-write.service.js';
import { Authenticated } from 'src/middleware/auth.guard.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { sendFile } from 'src/utils/file.js';

@ApiExcludeController()
@Controller('federation')
export class FederationController {
  constructor(
    private peerSyncService: PeerSyncService,
    private grantService: GrantService,
    private peerAssetFileService: PeerAssetFileService,
    private peerAvatarService: PeerAvatarService,
    private peerWriteService: PeerWriteService,
    private peerActivityService: PeerActivityService,
    private logger: LoggingRepository,
  ) {
    this.logger.setContext(FederationController.name);
  }

  @Get('v1/hello')
  @FederationRoute()
  hello(@Peer() peer: string) {
    return { name: fedimmichSettings().instanceName, peer };
  }

  @Post('v1/hello')
  @HttpCode(HttpStatus.OK)
  @FederationRoute()
  echo(@Peer() peer: string, @Body() body: unknown) {
    return { name: fedimmichSettings().instanceName, peer, echo: body };
  }

  @Get('v1/hello/grant')
  @GrantRoute()
  helloGrant(@Granted() grant: GrantedAccess) {
    return { name: fedimmichSettings().instanceName, ...grant };
  }

  @Get('v1/trusted-instances')
  @FederationRoute()
  trustedInstances(): TrustedInstancesAnswer {
    return { instances: fedimmichSettings().trustedInstances };
  }

  @Post('v1/sync')
  @HttpCode(HttpStatus.OK)
  @FederationRoute()
  @Header('Content-Type', 'application/jsonlines+json')
  async sync(@Peer() peer: string, @Body() { cursors }: SyncRequestDto, @Res() res: Response) {
    await this.peerSyncService.stream(peer, cursors, res);
  }

  @Post('v1/grants')
  @HttpCode(HttpStatus.OK)
  @FederationRoute()
  grant(@Peer() peer: string, @Body() body: GrantRequestDto) {
    return this.grantService.issue(peer, body);
  }

  @Patch('v1/albums/:id')
  @HttpCode(HttpStatus.NO_CONTENT)
  @FederationRoute()
  updateAlbum(@Peer() peer: string, @Param('id') id: string, @Body() body: AlbumWriteDto) {
    return this.peerWriteService.updateAlbum(peer, id, body);
  }

  // Removals are POSTs, since a DELETE body has no defined meaning.
  @Post('v1/albums/:id/assets/remove')
  @HttpCode(HttpStatus.NO_CONTENT)
  @FederationRoute()
  removeAlbumAssets(@Peer() peer: string, @Param('id') id: string, @Body() body: AlbumAssetsRemoveDto) {
    return this.peerWriteService.removeAlbumAssets(peer, id, body);
  }

  @Post('v1/albums/:id/assets')
  @HttpCode(HttpStatus.OK)
  @FederationRoute()
  addAlbumAssets(@Peer() peer: string, @Param('id') id: string, @Body() body: AlbumAssetsAddDto) {
    return this.peerWriteService.addAlbumAssets(peer, id, body);
  }

  @Post('v1/albums/:id/members')
  @HttpCode(HttpStatus.NO_CONTENT)
  @FederationRoute()
  addAlbumMembers(@Peer() peer: string, @Param('id') id: string, @Body() body: AlbumMembersAddDto) {
    return this.peerWriteService.addAlbumMembers(peer, id, body);
  }

  @Post('v1/albums/:id/members/remove')
  @HttpCode(HttpStatus.NO_CONTENT)
  @FederationRoute()
  removeAlbumMember(@Peer() peer: string, @Param('id') id: string, @Body() body: AlbumMemberRemoveDto) {
    return this.peerWriteService.removeAlbumMember(peer, id, body);
  }

  @Patch('v1/albums/:id/members')
  @HttpCode(HttpStatus.NO_CONTENT)
  @FederationRoute()
  updateAlbumMember(@Peer() peer: string, @Param('id') id: string, @Body() body: AlbumMemberUpdateDto) {
    return this.peerWriteService.updateAlbumMember(peer, id, body);
  }

  @Post('v1/albums/:id/activities/search')
  @HttpCode(HttpStatus.OK)
  @FederationRoute()
  searchActivities(@Peer() peer: string, @Param('id') id: string, @Body() body: ActivitySearchDto) {
    return this.peerActivityService.search(peer, id, body);
  }

  @Post('v1/albums/:id/activities/statistics')
  @HttpCode(HttpStatus.OK)
  @FederationRoute()
  activityStatistics(@Peer() peer: string, @Param('id') id: string, @Body() body: ActivityStatisticsDto) {
    return this.peerActivityService.statistics(peer, id, body);
  }

  @Post('v1/albums/:id/activities')
  @HttpCode(HttpStatus.OK)
  @FederationRoute()
  createActivity(@Peer() peer: string, @Param('id') id: string, @Body() body: ActivityCreateDto) {
    return this.peerActivityService.create(peer, id, body);
  }

  @Post('v1/albums/:id/activities/:activityId/delete')
  @HttpCode(HttpStatus.NO_CONTENT)
  @FederationRoute()
  deleteActivity(
    @Peer() peer: string,
    @Param('id') id: string,
    @Param('activityId') activityId: string,
    @Body() body: ActivityDeleteDto,
  ) {
    return this.peerActivityService.delete(peer, id, activityId, body);
  }

  // Without the resolver, so a remote path is never fetched for the caller.
  @Get('v1/assets/:id/:file')
  @GrantRoute()
  async asset(
    @Granted() grant: GrantedAccess,
    @Param('id') id: string,
    @Param('file') file: string,
    @Res() res: Response,
    @Next() next: NextFunction,
  ) {
    const noFile = (error?: unknown) => next(error instanceof NotFoundException ? new NoFileException() : error);
    await sendFile(res, noFile, () => this.peerAssetFileService.getFileForGrant(grant, id, file), this.logger);
  }

  @Get('v1/users/:id/avatar')
  @FederationRoute()
  async avatar(@Peer() peer: string, @Param('id') id: string, @Res() res: Response, @Next() next: NextFunction) {
    const noFile = (error?: unknown) => next(error instanceof NotFoundException ? new NoFileException() : error);
    await sendFile(res, noFile, () => this.peerAvatarService.getAvatar(peer, id), this.logger);
  }

  // Unguarded: the key document already publishes the version.
  @All('*path')
  @Authenticated({ public: true })
  unknown(@Param('path') path: string[]) {
    if (path[0] === 'v1') {
      throw new NotFoundException();
    }
    throw new UnsupportedVersionException();
  }
}
