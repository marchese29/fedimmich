import {
  All,
  BadRequestException,
  Body,
  Controller,
  Get,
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
import { InvalidAckError, parseCursors } from 'src/fedimmich/peer-sync-payload.js';
import { PeerSyncService } from 'src/fedimmich/peer-sync.service.js';
import { Authenticated } from 'src/middleware/auth.guard.js';

@ApiExcludeController()
@Controller('federation')
export class FederationController {
  constructor(private peerSyncService: PeerSyncService) {}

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

  @Post('v1/sync')
  @HttpCode(HttpStatus.OK)
  @FederationRoute()
  async sync(@Peer() peer: string, @Body() body: unknown, @Res() res: Response) {
    let cursors;
    try {
      cursors = parseCursors(body);
    } catch (error) {
      if (error instanceof InvalidAckError) {
        throw new BadRequestException(error.message);
      }
      throw error;
    }
    res.setHeader('Content-Type', 'application/jsonlines+json');
    await this.peerSyncService.stream(peer, cursors, res);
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
