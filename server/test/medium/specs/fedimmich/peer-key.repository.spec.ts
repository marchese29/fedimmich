import { Kysely, sql } from 'kysely';
import { generateKeyPairSync, KeyObject } from 'node:crypto';
import { createServer, Server, ServerResponse } from 'node:http';
import { AddressInfo } from 'node:net';
import { PeerKeyError, PeerKeyRepository } from 'src/fedimmich/peer-key.repository.js';
import { getKyselyDB } from 'test/utils.js';

type Reply = (response: ServerResponse) => void;

const newKey = () => generateKeyPairSync('ed25519').publicKey;

const sameAs = (expected: KeyObject) => (actual: KeyObject) => actual.equals(expected);

const documentFor = (name: string, key: KeyObject) => {
  const { kty, crv, x } = key.export({ format: 'jwk' });
  return { name, publicKey: { kty, crv, x }, apiVersion: 1 };
};

const json =
  (body: unknown): Reply =>
  (response) => {
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify(body));
  };

describe(PeerKeyRepository.name, () => {
  let db: Kysely<any>;
  let server: Server;
  let instance: string;
  let requests: number;
  let reply: Reply;

  const backdate = () =>
    sql`UPDATE "fedimmich_peer_key" SET "attemptedAt" = now() - interval '61 seconds'`.execute(db);

  beforeAll(async () => {
    db = await getKyselyDB();
    server = createServer((request, response) => {
      requests++;
      if (request.url === '/.well-known/fedimmich') {
        reply(response);
      } else {
        response.writeHead(404).end();
      }
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    instance = `127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve));
    await db.destroy();
  });

  beforeEach(async () => {
    vi.stubEnv('FEDIMMICH_ALLOW_HTTP', 'true');
    await sql`DELETE FROM "fedimmich_peer_key"`.execute(db);
    requests = 0;
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('fetches the key once', async () => {
    const key = newKey();
    reply = json(documentFor(instance, key));
    const repository = new PeerKeyRepository(db);

    await expect(repository.get(instance)).resolves.toSatisfy(sameAs(key));
    await expect(repository.get(instance)).resolves.toSatisfy(sameAs(key));
    expect(requests).toBe(1);
  });

  it('gives the stored key to another repository without a request', async () => {
    const key = newKey();
    reply = json(documentFor(instance, key));
    await new PeerKeyRepository(db).get(instance);

    await expect(new PeerKeyRepository(db).get(instance)).resolves.toSatisfy(sameAs(key));
    expect(requests).toBe(1);
  });

  it('refuses a document that names another instance', async () => {
    reply = json(documentFor('c.example', newKey()));

    await expect(new PeerKeyRepository(db).get(instance)).rejects.toThrow(PeerKeyError);
  });

  it.each<[string, Reply]>([
    ['a 404', (response) => response.writeHead(404).end()],
    ['malformed JSON', (response) => response.writeHead(200).end('{')],
    [
      'a non-Ed25519 key',
      (response) => {
        const { publicKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
        const { kty, crv, x } = publicKey.export({ format: 'jwk' });
        json({ name: instance, publicKey: { kty, crv, x }, apiVersion: 1 })(response);
      },
    ],
  ])('refuses %s and does not fetch again within a minute', async (_, failure) => {
    reply = failure;
    const repository = new PeerKeyRepository(db);

    await expect(repository.get(instance)).rejects.toThrow(PeerKeyError);
    await expect(repository.get(instance)).rejects.toThrow(PeerKeyError);
    expect(requests).toBe(1);
  });

  it('refreshes only after a minute', async () => {
    const first = newKey();
    const second = newKey();
    reply = json(documentFor(instance, first));
    const repository = new PeerKeyRepository(db);
    await repository.get(instance);
    reply = json(documentFor(instance, second));

    await expect(repository.refresh(instance)).resolves.toSatisfy(sameAs(first));
    expect(requests).toBe(1);

    await backdate();
    await expect(repository.refresh(instance)).resolves.toSatisfy(sameAs(second));
    await expect(repository.get(instance)).resolves.toSatisfy(sameAs(second));
    expect(requests).toBe(2);
  });

  it('keeps the stored key when a refresh fails', async () => {
    const key = newKey();
    reply = json(documentFor(instance, key));
    const repository = new PeerKeyRepository(db);
    await repository.get(instance);
    reply = (response) => response.writeHead(500).end();

    await backdate();
    await expect(repository.refresh(instance)).rejects.toThrow(PeerKeyError);
    await expect(repository.get(instance)).resolves.toSatisfy(sameAs(key));
  });
});
