import { SignJWT, decodeJwt, errors, jwtVerify } from 'jose';
import { createZodDto } from '@immich/nestjs-standard-schema/zod';
import { KeyObject } from 'node:crypto';
import z from 'zod';
import { isValidPeer } from 'src/fedimmich/uri.js';

export const GRANT_LIFETIME_MS = 60 * 60 * 1000;

const ALG = 'EdDSA';
const TYP = 'fedimmich-grant+jwt';

/** `holder` has a member of `album`, which `issuer` hosts, for use at `audience`. */
export type Grant = { issuer: string; audience: string; holder: string; album: string; expiresAt: Date };

export class GrantError extends Error {}
/** The grant's signature does not verify, which a replaced issuer key can explain. */
export class GrantSignatureError extends GrantError {}

const PeerSchema = z.string().refine(isValidPeer, 'Not an instance name');

const ClaimsSchema = z.object({ sub: PeerSchema, album: z.uuid() });

export const GrantRequestSchema = z.object({ album: z.uuid(), audience: PeerSchema });

export class GrantRequestDto extends createZodDto(GrantRequestSchema) {}

const seconds = (date: Date) => Math.floor(date.getTime() / 1000);

/** The token's issuer, without verifying anything. */
export const readGrantIssuer = (token: string): string | undefined => {
  try {
    const { iss } = decodeJwt(token);
    return iss;
  } catch {
    return undefined;
  }
};

export const signGrant = async (
  { issuer, audience, holder, album }: Omit<Grant, 'expiresAt'>,
  privateKey: KeyObject,
  now = new Date(),
): Promise<{ token: string; expiresAt: Date }> => {
  const expiresAt = new Date((seconds(now) + GRANT_LIFETIME_MS / 1000) * 1000);
  const token = await new SignJWT({ album })
    .setProtectedHeader({ alg: ALG, typ: TYP })
    .setIssuer(issuer)
    .setAudience(audience)
    .setSubject(holder)
    .setIssuedAt(now)
    .setExpirationTime(expiresAt)
    .sign(privateKey);
  return { token, expiresAt };
};

/** Throws a `GrantError` unless the token verifies with `publicKey`, is unexpired, and names the expected issuer and audience. */
export const verifyGrant = async (
  token: string,
  publicKey: KeyObject,
  expected: { issuer: string; audience: string },
  now = new Date(),
): Promise<Grant> => {
  let payload: Record<string, unknown>;
  try {
    ({ payload } = await jwtVerify(token, publicKey, {
      algorithms: [ALG],
      typ: TYP,
      issuer: expected.issuer,
      audience: expected.audience,
      currentDate: now,
      requiredClaims: ['exp', 'sub'],
    }));
  } catch (error) {
    if (error instanceof errors.JWSSignatureVerificationFailed) {
      throw new GrantSignatureError(error.message);
    }
    throw new GrantError((error as Error).message);
  }

  const claims = ClaimsSchema.safeParse(payload);
  if (!claims.success) {
    throw new GrantError('Malformed holder or album');
  }
  return {
    issuer: expected.issuer,
    audience: expected.audience,
    holder: claims.data.sub,
    album: claims.data.album,
    expiresAt: new Date((payload.exp as number) * 1000),
  };
};
