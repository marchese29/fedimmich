import {
  All,
  Body,
  Controller,
  Get,
  Header,
  HttpCode,
  HttpStatus,
  NotFoundException,
  Param,
  Post,
  Res,
} from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import type { Response } from 'express';
import { parseFedimmichSettings } from 'src/fedimmich/config.js';
import { UnsupportedVersionException } from 'src/fedimmich/federation-api.js';
import { FederationRoute, Peer } from 'src/fedimmich/federation.guard.js';
import { GrantRoute, Granted, type GrantedAccess } from 'src/fedimmich/grant.guard.js';
import { GrantRequestDto } from 'src/fedimmich/grant.js';
import { GrantService } from 'src/fedimmich/grant.service.js';
import { SyncRequestDto } from 'src/fedimmich/peer-sync-payload.js';
import { PeerSyncService } from 'src/fedimmich/peer-sync.service.js';
import { Authenticated } from 'src/middleware/auth.guard.js';

@ApiExcludeController()
@Controller('federation')
export class FederationController {
  constructor(
    private peerSyncService: PeerSyncService,
    private grantService: GrantService,
  ) {}

  @Get('v1/hello')
  @FederationRoute()
  hello(@Peer() peer: string) {
    return { name: parseFedimmichSettings().instanceName, peer };
  }

  @Post('v1/hello')
  @HttpCode(HttpStatus.OK)
  @FederationRoute()
  echo(@Peer() peer: string, @Body() body: unknown) {
    return { name: parseFedimmichSettings().instanceName, peer, echo: body };
  }

  @Get('v1/hello/grant')
  @GrantRoute()
  helloGrant(@Granted() grant: GrantedAccess) {
    return { name: parseFedimmichSettings().instanceName, ...grant };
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
