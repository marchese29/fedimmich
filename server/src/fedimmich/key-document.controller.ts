import { Controller, Get, NotFoundException } from '@nestjs/common';
import { ApiExcludeEndpoint } from '@nestjs/swagger';
import { parseFedimmichSettings } from 'src/fedimmich/config.js';
import { InstanceKeyRepository } from 'src/fedimmich/instance-key.repository.js';
import { Authenticated } from 'src/middleware/auth.guard.js';

export const FEDERATION_API_VERSION = 1;

export type KeyDocument = {
  name: string;
  publicKey: { kty: string; crv: string; x: string };
  apiVersion: number;
};

@Controller()
export class KeyDocumentController {
  constructor(private instanceKeyRepository: InstanceKeyRepository) {}

  @ApiExcludeEndpoint()
  @Get('.well-known/fedimmich')
  @Authenticated({ public: true })
  async getKeyDocument(): Promise<KeyDocument> {
    const name = parseFedimmichSettings().instanceName;
    if (!name) {
      throw new NotFoundException();
    }

    const { publicKey } = await this.instanceKeyRepository.getOrCreate();
    const { kty, crv, x } = publicKey.export({ format: 'jwk' });
    return { name, publicKey: { kty: kty!, crv: crv!, x: x! }, apiVersion: FEDERATION_API_VERSION };
  }
}
