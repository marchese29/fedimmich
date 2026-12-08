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
import { parseFedimmichSettings } from 'src/fedimmich/config.js';
import { BadSignatureException, NotListedException } from 'src/fedimmich/federation-api.js';
import { PeerKeyError } from 'src/fedimmich/peer-key.repository.js';
import { RequestVerifier } from 'src/fedimmich/request-verifier.js';
import { ReceivedRequest, SignatureError, readKeyId } from 'src/fedimmich/signature.js';
import { Authenticated } from 'src/middleware/auth.guard.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';

type FederationRequest = RawBodyRequest<Request> & { federationPeer?: string };

/** Admits a request signed by an instance on the trusted-instance list, and records that instance as the peer. */
@Injectable()
export class FederationGuard implements CanActivate {
  constructor(
    private verifier: RequestVerifier,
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

    try {
      await this.verifier.verify(caller, this.verifier.received(request, settings, settings.instanceName));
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
}

/** The instance that signed the request. */
export const Peer = createParamDecorator(
  (_data, context: ExecutionContext) => context.switchToHttp().getRequest<FederationRequest>().federationPeer,
);

export const FederationRoute = () => applyDecorators(Authenticated({ public: true }), UseGuards(FederationGuard));
