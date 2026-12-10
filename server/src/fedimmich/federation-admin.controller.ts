import { BadRequestException, Controller, Get, Param, Query } from '@nestjs/common';
import { ApiExcludeEndpoint } from '@nestjs/swagger';
import { GrantRequestSchema } from 'src/fedimmich/grant.js';
import {
  BadGrantByPeerError,
  InstanceNotTrustedError,
  NoGrantByPeerError,
  NoInstanceNameError,
  NotListedByPeerError,
  PeerClient,
  PeerRequest,
  PeerResponseError,
  PeerVersionError,
} from 'src/fedimmich/peer-client.js';
import { isValidPeer } from 'src/fedimmich/uri.js';
import { Authenticated } from 'src/middleware/auth.guard.js';

const PEER_ERRORS = [
  NoInstanceNameError,
  InstanceNotTrustedError,
  NotListedByPeerError,
  NoGrantByPeerError,
  BadGrantByPeerError,
  PeerVersionError,
  PeerResponseError,
];

@Controller('admin/fedimmich')
export class FederationAdminController {
  constructor(private peerClient: PeerClient) {}

  /** Calls another instance's hello route, to check that the two can talk. */
  @ApiExcludeEndpoint()
  @Get('hello/:instance')
  @Authenticated({ admin: true })
  hello(@Param('instance') instance: string): Promise<{ name: string; peer: string }> {
    return this.callPeer(instance, { method: 'GET', path: '/hello' });
  }

  /** Asks another instance for a grant to one of its albums, given by its ID there. */
  @ApiExcludeEndpoint()
  @Get('grant/:instance')
  @Authenticated({ admin: true })
  grant(
    @Param('instance') instance: string,
    @Query('album') album: string,
    @Query('audience') audience: string,
  ): Promise<{ grant: string; expiresAt: string }> {
    const body = GrantRequestSchema.safeParse({ album, audience });
    if (!body.success) {
      throw new BadRequestException('Not an album ID and an instance name');
    }
    return this.callPeer(instance, { method: 'POST', path: '/grants', body: body.data });
  }

  /** Presents a grant to another instance's grant hello route, to check that it is honoured. */
  @ApiExcludeEndpoint()
  @Get('hello-grant/:instance')
  @Authenticated({ admin: true })
  helloGrant(
    @Param('instance') instance: string,
    @Query('grant') grant: string,
  ): Promise<{ name: string; holder: string; issuer: string; album: string }> {
    if (typeof grant !== 'string' || grant.length === 0) {
      throw new BadRequestException('No grant');
    }
    return this.callPeer(instance, { method: 'GET', path: '/hello/grant', grant });
  }

  private async callPeer<T>(instance: string, request: PeerRequest): Promise<T> {
    if (!isValidPeer(instance)) {
      throw new BadRequestException('Not an instance name');
    }
    try {
      return await this.peerClient.call<T>(instance, request);
    } catch (error) {
      if (PEER_ERRORS.some((type) => error instanceof type)) {
        throw new BadRequestException((error as Error).message);
      }
      throw error;
    }
  }
}
