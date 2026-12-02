import { RawBodyRequest } from '@nestjs/common';
import { IncomingMessage, ServerResponse } from 'node:http';
import { keepFederationRawBody } from 'src/fedimmich/federation-api.js';

const parse = (url: string) => {
  const req = { url } as RawBodyRequest<IncomingMessage>;
  keepFederationRawBody(req, {} as ServerResponse, Buffer.from('{}'));
  return req.rawBody;
};

describe(keepFederationRawBody.name, () => {
  it('keeps the body of a federation request', () => {
    expect(parse('/api/federation/v1/hello')).toEqual(Buffer.from('{}'));
  });

  it.each(['/api/albums', '/api/federationx', '/federation/v1/hello'])('leaves %s alone', (url) => {
    expect(parse(url)).toBeUndefined();
  });
});
