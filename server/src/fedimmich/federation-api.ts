import { HttpException, HttpStatus, RawBodyRequest } from '@nestjs/common';
import { IncomingMessage, ServerResponse } from 'node:http';

export const FEDERATION_PATH = '/api/federation/';
export const PEER_TIMEOUT_MS = 10_000;
/** Above the sender's 25 s hold, below nginx's 60 s idle timeout. */
export const PEER_STREAM_SILENCE_MS = 40_000;

export enum FederationErrorCode {
  NotListed = 'not_listed',
  BadSignature = 'bad_signature',
  UnsupportedVersion = 'unsupported_version',
  NoGrant = 'no_grant',
}

/** A body-parser `verify` hook: keeps the raw bytes of federation requests, which signatures cover. */
export const keepFederationRawBody = (req: RawBodyRequest<IncomingMessage>, _res: ServerResponse, buf: Buffer) => {
  if (req.url?.startsWith(FEDERATION_PATH)) {
    req.rawBody = buf;
  }
};

export class NotListedException extends HttpException {
  constructor() {
    super(
      { message: 'This instance does not accept requests from the caller', code: FederationErrorCode.NotListed },
      HttpStatus.FORBIDDEN,
    );
  }
}

export class NoGrantException extends HttpException {
  constructor() {
    super(
      { message: 'No grant for this album is issued to the caller', code: FederationErrorCode.NoGrant },
      HttpStatus.FORBIDDEN,
    );
  }
}

export class BadSignatureException extends HttpException {
  constructor() {
    super(
      { message: 'The request signature was not accepted', code: FederationErrorCode.BadSignature },
      HttpStatus.UNAUTHORIZED,
    );
  }
}

export class UnsupportedVersionException extends HttpException {
  constructor() {
    super(
      { message: 'Unsupported federation API version', code: FederationErrorCode.UnsupportedVersion },
      HttpStatus.BAD_REQUEST,
    );
  }
}
