import { All, Body, Controller, Get, HttpCode, HttpStatus, NotFoundException, Param, Post } from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import { parseFedimmichSettings } from 'src/fedimmich/config.js';
import { UnsupportedVersionException } from 'src/fedimmich/federation-api.js';
import { FederationRoute, Peer } from 'src/fedimmich/federation.guard.js';
import { Authenticated } from 'src/middleware/auth.guard.js';

@ApiExcludeController()
@Controller('federation')
export class FederationController {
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
