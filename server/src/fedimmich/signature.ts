import { SignatureParameters, httpbis } from 'http-message-signatures';
import { Dictionary } from 'http-message-signatures/lib/structured-header.js';
import { KeyObject, createHash, sign, verify } from 'node:crypto';

export type SignableRequest = { method: string; url: string; body?: Buffer };

export type ReceivedRequest = {
  method: string;
  /** Built by the caller from its own name, not from the Host header. */
  targetUri: string;
  headers: Record<string, string | string[]>;
  body?: Buffer;
};

export class SignatureError extends Error {}

const ALG = 'ed25519';
const MAX_AGE_SECONDS = 300;
const MAX_SKEW_SECONDS = 60;
const COMPONENTS = ['@method', '@target-uri'];
const DIGEST = 'content-digest';

const hasBody = (body?: Buffer): body is Buffer => body !== undefined && body.length > 0;

const sha256 = (body: Buffer) => createHash('sha256').update(body).digest('base64');

const seconds = (date: Date) => Math.floor(date.getTime() / 1000);

const header = (headers: ReceivedRequest['headers'], name: string): string | undefined => {
  const entry = Object.entries(headers).find(([key]) => key.toLowerCase() === name);
  return Array.isArray(entry?.[1]) ? entry[1].join(', ') : entry?.[1];
};

/** Returns the headers to add: `Signature`, `Signature-Input`, and `Content-Digest` when there is a body. */
export const signRequest = async (
  request: SignableRequest,
  key: { name: string; privateKey: KeyObject },
  now = new Date(),
): Promise<Record<string, string>> => {
  const headers: Record<string, string> = {};
  if (hasBody(request.body)) {
    headers['Content-Digest'] = `sha-256=:${sha256(request.body)}:`;
  }

  const signed = await httpbis.signMessage(
    {
      key: { sign: (data) => Promise.resolve(sign(null, data, key.privateKey)) },
      fields: hasBody(request.body) ? [...COMPONENTS, DIGEST] : COMPONENTS,
      params: ['created', 'keyid', 'alg'],
      paramValues: { created: now, keyid: key.name, alg: ALG },
    },
    { method: request.method, url: request.url, headers },
  );
  return signed.headers as Record<string, string>;
};

const checkWindow = ({ created }: SignatureParameters, now: Date) => {
  if (!(created instanceof Date)) {
    throw new SignatureError('No created time');
  }
  const age = seconds(now) - seconds(created);
  if (age > MAX_AGE_SECONDS) {
    throw new SignatureError('Signature is too old');
  }
  if (-age > MAX_SKEW_SECONDS) {
    throw new SignatureError('Signature is from the future');
  }
};

const checkDigest = (request: ReceivedRequest) => {
  if (!hasBody(request.body)) {
    return;
  }
  const value = header(request.headers, DIGEST);
  if (value === undefined) {
    throw new SignatureError('No Content-Digest');
  }
  let digest: string | undefined;
  try {
    digest = new Dictionary(value).get('sha-256');
  } catch {
    throw new SignatureError('Malformed Content-Digest');
  }
  if (digest === undefined) {
    throw new SignatureError('No sha-256 Content-Digest');
  }
  if (digest !== `:${sha256(request.body)}:`) {
    throw new SignatureError('Content-Digest does not match the body');
  }
};

/**
Throws a `SignatureError` unless a signature on the request verifies with `publicKey`, covers
the method, target URI and (with a body) a matching sha-256 Content-Digest, and was created
between 300 s ago and 60 s from `now`.
*/
export const verifyRequest = async (request: ReceivedRequest, publicKey: KeyObject, now = new Date()) => {
  if (header(request.headers, 'signature') === undefined || header(request.headers, 'signature-input') === undefined) {
    throw new SignatureError('Not signed');
  }
  checkDigest(request);

  let verified: boolean | null;
  try {
    verified = await httpbis.verifyMessage(
      {
        // The library's own age check reads the system clock, so the window is checked in keyLookup.
        notAfter: seconds(now) + MAX_SKEW_SECONDS,
        requiredParams: ['created', 'keyid', 'alg'],
        requiredFields: hasBody(request.body) ? [...COMPONENTS, DIGEST] : COMPONENTS,
        keyLookup: (params) => {
          checkWindow(params, now);
          return Promise.resolve({
            algs: [ALG],
            verify: (data, signature) => Promise.resolve(verify(null, data, publicKey, signature)),
          });
        },
      },
      { method: request.method, url: request.targetUri, headers: request.headers },
    );
  } catch (error) {
    throw error instanceof SignatureError ? error : new SignatureError((error as Error).message);
  }
  if (!verified) {
    throw new SignatureError('Signature does not verify');
  }
};

/** The signer's name from `Signature-Input`, without verifying anything. */
export const readKeyId = async (headers: ReceivedRequest['headers']): Promise<string | undefined> => {
  let keyid: unknown;
  try {
    await httpbis.verifyMessage(
      {
        keyLookup: (params) => {
          keyid ??= params.keyid;
          return Promise.resolve(null);
        },
      },
      { method: 'GET', url: 'https://invalid/', headers },
    );
  } catch {
    return undefined;
  }
  return typeof keyid === 'string' ? keyid : undefined;
};
