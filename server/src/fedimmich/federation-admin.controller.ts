import { BadRequestException, Controller, Get, Param } from '@nestjs/common';
import { ApiExcludeEndpoint } from '@nestjs/swagger';
import {
  InstanceNotTrustedError,
  NoInstanceNameError,
  NotListedByPeerError,
  PeerClient,
  PeerResponseError,
  PeerVersionError,
} from 'src/fedimmich/peer-client.js';
import { isValidPeer } from 'src/fedimmich/uri.js';
import { Authenticated } from 'src/middleware/auth.guard.js';

const PEER_ERRORS = [
  NoInstanceNameError,
  InstanceNotTrustedError,
  NotListedByPeerError,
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
  async hello(@Param('instance') instance: string): Promise<{ name: string; peer: string }> {
    if (!isValidPeer(instance)) {
      throw new BadRequestException('Not an instance name');
    }
    try {
      return await this.peerClient.call(instance, { method: 'GET', path: '/hello' });
    } catch (error) {
      if (PEER_ERRORS.some((type) => error instanceof type)) {
        throw new BadRequestException((error as Error).message);
      }
      throw error;
    }
  }
}
