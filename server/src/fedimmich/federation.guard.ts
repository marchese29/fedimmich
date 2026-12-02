import {
  CanActivate,
  ExecutionContext,
  Injectable,
  NotFoundException,
  RawBodyRequest,
  UseGuards,
  applyDecorators,
  createParamDecorator,
} from '@nestjs/common';
import { Request } from 'express';
import { instanceOrigin, parseFedimmichSettings } from 'src/fedimmich/config.js';
import { BadSignatureException, NotListedException } from 'src/fedimmich/federation-api.js';
import { PeerKeyError, PeerKeyRepository } from 'src/fedimmich/peer-key.repository.js';
import { ReceivedRequest, SignatureError, readKeyId, verifyRequest } from 'src/fedimmich/signature.js';
import { Authenticated } from 'src/middleware/auth.guard.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';

type FederationRequest = RawBodyRequest<Request> & { federationPeer?: string };

/** Admits a request signed by an instance on the trusted-instance list, and records that instance as the peer. */
@Injectable()
export class FederationGuard implements CanActivate {
  constructor(
    private peerKeys: PeerKeyRepository,
    private logger: LoggingRepository,
  ) {
    this.logger.setContext(FederationGuard.name);
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<FederationRequest>();
    const settings = parseFedimmichSettings();
    if (!settings.instanceName) {
      throw new NotFoundException();
    }

    const caller = await readKeyId(request.headers as ReceivedRequest['headers']);
    if (!caller) {
      throw new BadSignatureException();
    }
    if (!settings.trustedInstances.includes(caller)) {
      throw new NotListedException();
    }

    const received: ReceivedRequest = {
      method: request.method,
      targetUri: instanceOrigin(settings, settings.instanceName) + request.originalUrl,
      headers: request.headers as ReceivedRequest['headers'],
      body: request.rawBody,
    };
    try {
      await this.verify(caller, received);
    } catch (error) {
      if (error instanceof PeerKeyError || error instanceof SignatureError) {
        this.logger.warn(`Refused a request from ${caller}: ${error.message}`);
        throw new BadSignatureException();
      }
      throw error;
    }

    request.federationPeer = caller;
    return true;
  }

  /** On failure, retries once with a refetched key, which is how a replaced key is picked up. */
  private async verify(caller: string, received: ReceivedRequest) {
    const key = await this.peerKeys.get(caller);
    try {
      await verifyRequest(received, key);
    } catch (error) {
      if (!(error instanceof SignatureError)) {
        throw error;
      }
      const fresh = await this.peerKeys.refresh(caller);
      if (fresh.equals(key)) {
        throw error;
      }
      await verifyRequest(received, fresh);
    }
  }
}

/** The instance that signed the request. */
export const Peer = createParamDecorator(
  (_data, context: ExecutionContext) => context.switchToHttp().getRequest<FederationRequest>().federationPeer,
);

export const FederationRoute = () => applyDecorators(Authenticated({ public: true }), UseGuards(FederationGuard));
