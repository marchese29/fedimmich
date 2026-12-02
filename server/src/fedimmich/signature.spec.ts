import { httpbis } from 'http-message-signatures';
import { createPublicKey, generateKeyPairSync, verify } from 'node:crypto';
import { ReceivedRequest, SignatureError, readKeyId, signRequest, verifyRequest } from 'src/fedimmich/signature.js';

// RFC 9421 appendix B.1.4 and B.2.6.
const RFC_PUBLIC_KEY = `-----BEGIN PUBLIC KEY-----
MCowBQYDK2VwAyEAJrQLj5P/89iXES9+vFgrIy29clF9CC/oPPsw3c5D0bs=
-----END PUBLIC KEY-----`;

const rfcRequest = {
  method: 'POST',
  url: 'https://example.com/foo?param=Value&Pet=dog',
  headers: {
    Host: 'example.com',
    Date: 'Tue, 20 Apr 2021 02:07:55 GMT',
    'Content-Type': 'application/json',
    'Content-Digest':
      'sha-512=:WZDPaVn/7XgHaAy8pmojAkGWoRx2UFChF41A2svX+TaPm+AbwAgBWnrIiYllu7BNNyealdVLvRwEmTHWXvJwew==:',
    'Content-Length': '18',
    'Signature-Input':
      'sig-b26=("date" "@method" "@path" "@authority" "content-type" "content-length");created=1618884473;keyid="test-key-ed25519"',
    Signature: 'sig-b26=:wqcAqbmYJ2ji2glfAMaRy4gruYYnx2nEFN2HN6jrnDnQCK1u02Gb04v9EDgwUPiu4A0w6vuQv5lIp5WPpBKRCw==:',
  },
};

describe('RFC 9421 Ed25519 test vector', () => {
  const publicKey = createPublicKey(RFC_PUBLIC_KEY);
  const verifyRfc = (request: typeof rfcRequest) =>
    httpbis.verifyMessage(
      {
        notAfter: new Date(1_618_884_474_000),
        keyLookup: () =>
          Promise.resolve({
            id: 'test-key-ed25519',
            algs: ['ed25519'],
            verify: (data, signature) => Promise.resolve(verify(null, data, publicKey, signature)),
          }),
      },
      request,
    );

  it('verifies', async () => {
    await expect(verifyRfc(rfcRequest)).resolves.toBe(true);
  });

  it('fails when a covered component changes', async () => {
    await expect(verifyRfc({ ...rfcRequest, method: 'PUT' })).resolves.toBe(false);
  });
});

const refused = (promise: Promise<void>) => expect(promise).rejects.toBeInstanceOf(SignatureError);

describe('request signatures', () => {
  const signer = generateKeyPairSync('ed25519');
  const other = generateKeyPairSync('ed25519');
  const key = { name: 'b.example', privateKey: signer.privateKey };
  const now = new Date('2026-12-02T12:00:00Z');
  const url = 'https://c.example/federation/hello';
  const body = Buffer.from('{"hello":"world"}');

  const at = (offsetSeconds: number) => new Date(now.getTime() + offsetSeconds * 1000);

  const signed = async (overrides: Partial<ReceivedRequest> = {}, signedAt = now): Promise<ReceivedRequest> => {
    const headers = await signRequest({ method: 'POST', url, body }, key, signedAt);
    return { method: 'POST', targetUri: url, headers, body, ...overrides };
  };

  it('round-trips a request with a body', async () => {
    const request = await signed();
    expect(request.headers['Content-Digest']).toMatch(/^sha-256=:.+:$/);
    await expect(verifyRequest(request, signer.publicKey, now)).resolves.toBeUndefined();
  });

  it('round-trips a request without a body', async () => {
    const headers = await signRequest({ method: 'GET', url }, key, now);
    expect(headers['Content-Digest']).toBeUndefined();
    await expect(
      verifyRequest({ method: 'GET', targetUri: url, headers }, signer.publicKey, now),
    ).resolves.toBeUndefined();
  });

  it('signs with the instance name, the created time and the algorithm', async () => {
    const { headers } = await signed();
    expect(headers['Signature-Input']).toBe(
      `sig=("@method" "@target-uri" "content-digest");created=${now.getTime() / 1000};keyid="b.example";alg="ed25519"`,
    );
  });

  it('refuses a changed body', async () => {
    await refused(verifyRequest(await signed({ body: Buffer.from('{"hello":"there"}') }), signer.publicKey, now));
  });

  it('refuses a changed method', async () => {
    await refused(verifyRequest(await signed({ method: 'PUT' }), signer.publicKey, now));
  });

  it('refuses a request presented to another instance', async () => {
    await refused(
      verifyRequest(await signed({ targetUri: 'https://d.example/federation/hello' }), signer.publicKey, now),
    );
  });

  it('refuses the wrong key', async () => {
    await refused(verifyRequest(await signed(), other.publicKey, now));
  });

  it('refuses a request with no Signature header', async () => {
    const request = await signed();
    const { Signature: _, ...headers } = request.headers;
    await refused(verifyRequest({ ...request, headers }, signer.publicKey, now));
  });

  it('refuses a body sent with the signature of a body-less request', async () => {
    const headers = await signRequest({ method: 'POST', url }, key, now);
    await refused(verifyRequest({ method: 'POST', targetUri: url, headers, body }, signer.publicKey, now));
  });

  it('refuses a body whose digest is not covered by the signature', async () => {
    const headers = await signRequest({ method: 'POST', url }, key, now);
    const withBody = await signed();
    const digest = { 'Content-Digest': withBody.headers['Content-Digest'] };
    await refused(
      verifyRequest(
        { method: 'POST', targetUri: url, headers: { ...headers, ...digest }, body },
        signer.publicKey,
        now,
      ),
    );
  });

  it('refuses a Content-Digest with no sha-256 entry', async () => {
    const request = await signed();
    const headers = { ...request.headers, 'Content-Digest': 'sha-512=:AAAA:' };
    await expect(verifyRequest({ ...request, headers }, signer.publicKey, now)).rejects.toThrow('No sha-256');
  });

  it.each([
    [-299, true],
    [-301, false],
    [59, true],
    [61, false],
  ])('with a signature created %i s from now, accepts: %s', async (offset, accepted) => {
    const result = verifyRequest(await signed({}, at(offset)), signer.publicKey, now);
    await (accepted ? expect(result).resolves.toBeUndefined() : refused(result));
  });

  describe(readKeyId.name, () => {
    it('returns the signer name', async () => {
      const { headers } = await signed();
      await expect(readKeyId(headers)).resolves.toBe('b.example');
    });

    it.each<Record<string, string>>([{}, { Signature: 'garbage', 'Signature-Input': '((' }])(
      'is undefined for %j',
      async (headers) => {
        await expect(readKeyId(headers)).resolves.toBeUndefined();
      },
    );
  });
});
