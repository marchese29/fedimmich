import { Injectable, RawBodyRequest } from '@nestjs/common';
import { Request } from 'express';
import { FedimmichSettings, instanceOrigin } from 'src/fedimmich/config.js';
import { PeerKeyRepository } from 'src/fedimmich/peer-key.repository.js';
import { ReceivedRequest, SignatureError, verifyRequest } from 'src/fedimmich/signature.js';

/** Verifies the signature on a federation request, for the guards. */
@Injectable()
export class RequestVerifier {
  constructor(private peerKeys: PeerKeyRepository) {}

  /** `name` is this instance's: the target URI is built from it, not from the Host header. */
  received(request: RawBodyRequest<Request>, settings: FedimmichSettings, name: string): ReceivedRequest {
    return {
      method: request.method,
      targetUri: instanceOrigin(settings, name) + request.originalUrl,
      headers: request.headers as ReceivedRequest['headers'],
      body: request.rawBody,
    };
  }

  /** On failure, retries once with a refetched key, which is how a replaced key is picked up. */
  async verify(signer: string, received: ReceivedRequest) {
    const key = await this.peerKeys.get(signer);
    try {
      await verifyRequest(received, key);
    } catch (error) {
      if (!(error instanceof SignatureError)) {
        throw error;
      }
      const fresh = await this.peerKeys.refresh(signer);
      if (fresh.equals(key)) {
        throw error;
      }
      await verifyRequest(received, fresh);
    }
  }
}
