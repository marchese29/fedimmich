import { BadRequestException, Controller, Get, Param, Query } from '@nestjs/common';
import { ApiExcludeEndpoint } from '@nestjs/swagger';
import { GrantRequestSchema } from 'src/fedimmich/grant.js';
import { GrantAnswer, GrantHelloAnswer, HelloAnswer, Peer, PeerClient, PeerError } from 'src/fedimmich/peer-client.js';
import { isValidPeer } from 'src/fedimmich/uri.js';
import { Authenticated } from 'src/middleware/auth.guard.js';

@Controller('admin/fedimmich')
export class FederationAdminController {
  constructor(private peerClient: PeerClient) {}

  /** Calls another instance's hello route, to check that the two can talk. */
  @ApiExcludeEndpoint()
  @Get('hello/:instance')
  @Authenticated({ admin: true })
  hello(@Param('instance') instance: string): Promise<HelloAnswer> {
    return this.callPeer(instance, (peer) => peer.hello());
  }

  /** Asks another instance for a grant to one of its albums, given by its ID there. */
  @ApiExcludeEndpoint()
  @Get('grant/:instance')
  @Authenticated({ admin: true })
  grant(
    @Param('instance') instance: string,
    @Query('album') album: string,
    @Query('audience') audience: string,
  ): Promise<GrantAnswer> {
    const body = GrantRequestSchema.safeParse({ album, audience });
    if (!body.success) {
      throw new BadRequestException('Not an album ID and an instance name');
    }
    return this.callPeer(instance, (peer) => peer.grant(body.data.album, body.data.audience));
  }

  /** Presents a grant to another instance's grant hello route, to check that it is honoured. */
  @ApiExcludeEndpoint()
  @Get('hello-grant/:instance')
  @Authenticated({ admin: true })
  helloGrant(@Param('instance') instance: string, @Query('grant') grant: string): Promise<GrantHelloAnswer> {
    if (typeof grant !== 'string' || grant.length === 0) {
      throw new BadRequestException('No grant');
    }
    return this.callPeer(instance, (peer) => peer.helloGrant(grant));
  }

  private async callPeer<T>(instance: string, call: (peer: Peer) => Promise<T>): Promise<T> {
    if (!isValidPeer(instance)) {
      throw new BadRequestException('Not an instance name');
    }
    try {
      return await call(this.peerClient.forInstance(instance));
    } catch (error) {
      if (error instanceof PeerError) {
        throw new BadRequestException(error.message);
      }
      throw error;
    }
  }
}
