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
import { FedimmichSettings, fedimmichSettings, instanceOrigin } from 'src/fedimmich/config.js';
import { BadSignatureException, NotListedException } from 'src/fedimmich/federation-api.js';
import { PeerKeyError, PeerKeyRepository } from 'src/fedimmich/peer-key.repository.js';
import { ReceivedRequest, SignatureError, readKeyId, verifyRequest } from 'src/fedimmich/signature.js';
import { Authenticated } from 'src/middleware/auth.guard.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';

type FederationRequest = RawBodyRequest<Request> & { federationPeer?: string };

const declaresBody = (request: Request) =>
  request.headers['transfer-encoding'] !== undefined || Number(request.headers['content-length'] ?? 0) !== 0;

/** The target URI is built from this instance's name, not from the Host header. A body whose bytes were not kept is refused. */
export const receivedRequest = (
  request: RawBodyRequest<Request>,
  settings: FedimmichSettings,
  instanceName: string,
): ReceivedRequest => {
  if (request.rawBody === undefined && declaresBody(request)) {
    throw new SignatureError('The body was not kept for the digest check');
  }
  return {
    method: request.method,
    targetUri: instanceOrigin(settings, instanceName) + request.originalUrl,
    headers: request.headers as ReceivedRequest['headers'],
    body: request.rawBody,
  };
};

/** Admits a request signed by an instance on the trusted-instance list, and records that instance as the peer. */
@Injectable()
export class FederationGuard implements CanActivate {
  constructor(
    private peerKeyRepository: PeerKeyRepository,
    private logger: LoggingRepository,
  ) {
    this.logger.setContext(FederationGuard.name);
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<FederationRequest>();
    const settings = fedimmichSettings();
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
      const received = receivedRequest(request, settings, settings.instanceName);
      await this.peerKeyRepository.withKey(
        caller,
        (key) => verifyRequest(received, key),
        (error) => error instanceof SignatureError,
      );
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
