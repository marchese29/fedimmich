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
import { BadGrantException, BadSignatureException, GRANT_HEADER } from 'src/fedimmich/federation-api.js';
import { Grant, GrantError, GrantSignatureError, readGrantIssuer, verifyGrant } from 'src/fedimmich/grant.js';
import { InstanceKeyRepository } from 'src/fedimmich/instance-key.repository.js';
import { PeerKeyError, PeerKeyRepository } from 'src/fedimmich/peer-key.repository.js';
import { RequestVerifier } from 'src/fedimmich/request-verifier.js';
import { ReceivedRequest, SignatureError, readKeyId } from 'src/fedimmich/signature.js';
import { Authenticated } from 'src/middleware/auth.guard.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';

export type GrantedAccess = Pick<Grant, 'holder' | 'issuer' | 'album'>;

type GrantRequest = RawBodyRequest<Request> & { federationGrant?: GrantedAccess };

/**
Admits a request that carries a grant for this instance, issued by this instance or one on the
trusted-instance list, and signed by the grant's holder. The holder need not be listed.
*/
@Injectable()
export class GrantGuard implements CanActivate {
  constructor(
    private instanceKeys: InstanceKeyRepository,
    private peerKeys: PeerKeyRepository,
    private verifier: RequestVerifier,
    private logger: LoggingRepository,
  ) {
    this.logger.setContext(GrantGuard.name);
  }

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const request = context.switchToHttp().getRequest<GrantRequest>();
    const settings = parseFedimmichSettings();
    const name = settings.instanceName;
    if (!name) {
      throw new NotFoundException();
    }

    const token = request.headers[GRANT_HEADER.toLowerCase()];
    if (typeof token !== 'string') {
      throw new BadGrantException();
    }
    const issuer = readGrantIssuer(token);
    if (!issuer || (issuer !== name && !settings.trustedInstances.includes(issuer))) {
      this.logger.warn(`Refused a grant from ${issuer ?? 'no issuer'}: not on the list`);
      throw new BadGrantException();
    }

    let grant: Grant;
    try {
      grant = await this.verifyGrant(token, issuer, name);
    } catch (error) {
      if (error instanceof GrantError || error instanceof PeerKeyError) {
        this.logger.warn(`Refused a grant from ${issuer}: ${error.message}`);
        throw new BadGrantException();
      }
      throw error;
    }

    const headers = request.headers as ReceivedRequest['headers'];
    if ((await readKeyId(headers)) !== grant.holder) {
      this.logger.warn(`Refused a grant for ${grant.holder}: the request is not signed as the holder`);
      throw new BadSignatureException();
    }
    try {
      await this.verifier.verify(grant.holder, this.verifier.received(request, settings, name));
    } catch (error) {
      if (error instanceof PeerKeyError || error instanceof SignatureError) {
        this.logger.warn(`Refused a request from ${grant.holder}: ${error.message}`);
        throw new BadSignatureException();
      }
      throw error;
    }

    request.federationGrant = { holder: grant.holder, issuer: grant.issuer, album: grant.album };
    return true;
  }

  /** A peer issuer's key is refetched once if the signature fails, as a request's is. */
  private async verifyGrant(token: string, issuer: string, name: string): Promise<Grant> {
    const expected = { issuer, audience: name };
    if (issuer === name) {
      const { publicKey } = await this.instanceKeys.getOrCreate();
      return verifyGrant(token, publicKey, expected);
    }

    const key = await this.peerKeys.get(issuer);
    try {
      return await verifyGrant(token, key, expected);
    } catch (error) {
      if (!(error instanceof GrantSignatureError)) {
        throw error;
      }
      const fresh = await this.peerKeys.refresh(issuer);
      if (fresh.equals(key)) {
        throw error;
      }
      return verifyGrant(token, fresh, expected);
    }
  }
}

/** The grant the request was admitted on. */
export const Granted = createParamDecorator(
  (_data, context: ExecutionContext) => context.switchToHttp().getRequest<GrantRequest>().federationGrant,
);

export const GrantRoute = () => applyDecorators(Authenticated({ public: true }), UseGuards(GrantGuard));
