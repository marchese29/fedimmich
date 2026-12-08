import { SignJWT, base64url } from 'jose';
import { generateKeyPairSync } from 'node:crypto';
import {
  GRANT_LIFETIME_MS,
  GrantError,
  GrantSignatureError,
  readGrantIssuer,
  signGrant,
  verifyGrant,
} from 'src/fedimmich/grant.js';

const refused = (promise: Promise<unknown>) => expect(promise).rejects.toBeInstanceOf(GrantError);

describe('grants', () => {
  const key = generateKeyPairSync('ed25519');
  const other = generateKeyPairSync('ed25519');
  const now = new Date('2026-12-06T12:00:00Z');
  const album = '0b6a8bd5-6c7a-4a43-9a4c-1a1f5e0c2f11';
  const grant = { issuer: 'a.example', audience: 'b.example', holder: 'c.example:8443', album };
  const expected = { issuer: 'a.example', audience: 'b.example' };

  const signRaw = (claims: Record<string, unknown>, typ = 'fedimmich-grant+jwt') =>
    new SignJWT(claims)
      .setProtectedHeader({ alg: 'EdDSA', typ })
      .setIssuer('a.example')
      .setAudience('b.example')
      .setIssuedAt(now)
      .setExpirationTime(new Date(now.getTime() + GRANT_LIFETIME_MS))
      .sign(key.privateKey);

  it('round trips', async () => {
    const { token, expiresAt } = await signGrant(grant, key.privateKey, now);
    expect(expiresAt).toEqual(new Date(now.getTime() + GRANT_LIFETIME_MS));
    await expect(verifyGrant(token, key.publicKey, expected, now)).resolves.toEqual({ ...grant, expiresAt });
  });

  it('is valid one millisecond before expiry', async () => {
    const { token, expiresAt } = await signGrant(grant, key.privateKey, now);
    await expect(verifyGrant(token, key.publicKey, expected, new Date(expiresAt.getTime() - 1))).resolves.toBeDefined();
  });

  it('is refused once expired', async () => {
    const { token, expiresAt } = await signGrant(grant, key.privateKey, now);
    await refused(verifyGrant(token, key.publicKey, expected, expiresAt));
  });

  it('is refused under another key', async () => {
    const { token } = await signGrant(grant, key.privateKey, now);
    await refused(verifyGrant(token, other.publicKey, expected, now));
  });

  it('reports a bad signature as its own error', async () => {
    const { token } = await signGrant(grant, key.privateKey, now);
    await expect(verifyGrant(token, other.publicKey, expected, now)).rejects.toBeInstanceOf(GrantSignatureError);
  });

  it('does not report an expired grant as a bad signature', async () => {
    const { token, expiresAt } = await signGrant(grant, key.privateKey, now);
    await expect(verifyGrant(token, key.publicKey, expected, expiresAt)).rejects.not.toBeInstanceOf(
      GrantSignatureError,
    );
  });

  it('reads the issuer without verifying', async () => {
    const { token } = await signGrant(grant, other.privateKey, now);
    expect(readGrantIssuer(token)).toBe('a.example');
  });

  it('reads no issuer from a token that is not a JWT', () => {
    expect(readGrantIssuer('nope')).toBeUndefined();
  });

  it('is refused from another issuer', async () => {
    const { token } = await signGrant(grant, key.privateKey, now);
    await refused(verifyGrant(token, key.publicKey, { ...expected, issuer: 'x.example' }, now));
  });

  it('is refused for another audience', async () => {
    const { token } = await signGrant(grant, key.privateKey, now);
    await refused(verifyGrant(token, key.publicKey, { ...expected, audience: 'x.example' }, now));
  });

  it('is refused without a holder', async () => {
    await refused(verifyGrant(await signRaw({ album }), key.publicKey, expected, now));
  });

  it('is refused with a malformed holder', async () => {
    await refused(verifyGrant(await signRaw({ album, sub: 'https://c.example' }), key.publicKey, expected, now));
  });

  it('is refused without an album', async () => {
    await refused(verifyGrant(await signRaw({ sub: 'c.example' }), key.publicKey, expected, now));
  });

  it('is refused with a malformed album', async () => {
    await refused(verifyGrant(await signRaw({ sub: 'c.example', album: 'nope' }), key.publicKey, expected, now));
  });

  it('is refused with another typ', async () => {
    const token = await signRaw({ sub: 'c.example', album }, 'JWT');
    await refused(verifyGrant(token, key.publicKey, expected, now));
  });

  it('is refused when signed with another algorithm', async () => {
    const hmac = new TextEncoder().encode('a shared secret of at least 32 bytes');
    const token = await new SignJWT({ sub: 'c.example', album })
      .setProtectedHeader({ alg: 'HS256', typ: 'fedimmich-grant+jwt' })
      .setIssuer('a.example')
      .setAudience('b.example')
      .setExpirationTime(new Date(now.getTime() + GRANT_LIFETIME_MS))
      .sign(hmac);
    await refused(verifyGrant(token, key.publicKey, expected, now));
  });

  it('is refused with a tampered payload', async () => {
    const { token } = await signGrant(grant, key.privateKey, now);
    const [header, payload, signature] = token.split('.', 3);
    const claims = JSON.parse(new TextDecoder().decode(base64url.decode(payload)));
    const tampered = base64url.encode(JSON.stringify({ ...claims, sub: 'x.example' }));
    await refused(verifyGrant(`${header}.${tampered}.${signature}`, key.publicKey, expected, now));
  });
});
