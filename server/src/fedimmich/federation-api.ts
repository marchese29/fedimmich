import { HttpException, HttpStatus, RawBodyRequest } from '@nestjs/common';
import { IncomingMessage, ServerResponse } from 'node:http';

export const FEDERATION_PATH = '/api/federation/';
export const PEER_TIMEOUT_MS = 10_000;

/** A body-parser `verify` hook: keeps the raw bytes of federation requests, which signatures cover. */
export const keepFederationRawBody = (req: RawBodyRequest<IncomingMessage>, _res: ServerResponse, buf: Buffer) => {
  if (req.url?.startsWith(FEDERATION_PATH)) {
    req.rawBody = buf;
  }
};

export class NotListedException extends HttpException {
  constructor() {
    super(
      { message: 'This instance does not accept requests from the caller', code: 'not_listed' },
      HttpStatus.FORBIDDEN,
    );
  }
}

export class BadSignatureException extends HttpException {
  constructor() {
    super({ message: 'The request signature was not accepted', code: 'bad_signature' }, HttpStatus.UNAUTHORIZED);
  }
}

export class UnsupportedVersionException extends HttpException {
  constructor() {
    super({ message: 'Unsupported federation API version', code: 'unsupported_version' }, HttpStatus.BAD_REQUEST);
  }
}
