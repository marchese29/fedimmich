import { generateKeyPairSync } from 'node:crypto';
import { IncomingMessage, Server, ServerResponse, createServer } from 'node:http';
import { AddressInfo } from 'node:net';
import { InstanceKeyRepository } from 'src/fedimmich/instance-key.repository.js';
import {
  InstanceNotTrustedError,
  NoInstanceNameError,
  NotListedByPeerError,
  PeerClient,
  PeerResponseError,
  PeerVersionError,
} from 'src/fedimmich/peer-client.js';
import { verifyRequest } from 'src/fedimmich/signature.js';

type Received = { method: string; url: string; headers: IncomingMessage['headers']; body: Buffer };

const reply = (status: number, body: unknown) => (response: ServerResponse) => {
  response.writeHead(status, { 'Content-Type': 'application/json' });
  response.end(JSON.stringify(body));
};

describe(PeerClient.name, () => {
  const key = generateKeyPairSync('ed25519');
  const client = new PeerClient({ getOrCreate: () => Promise.resolve(key) } as unknown as InstanceKeyRepository);
  let server: Server;
  let peer: string;
  let received: Received[];
  let respond: (response: ServerResponse) => void;

  beforeAll(async () => {
    server = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => {
        chunks.push(chunk);
      });
      request.on('end', () => {
        received.push({
          method: request.method!,
          url: request.url!,
          headers: request.headers,
          body: Buffer.concat(chunks),
        });
        respond(response);
      });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    peer = `127.0.0.1:${(server.address() as AddressInfo).port}`;
  });

  afterAll(async () => {
    await new Promise((resolve) => server.close(resolve));
  });

  beforeEach(() => {
    received = [];
    respond = reply(200, { ok: true });
    vi.unstubAllEnvs();
    vi.stubEnv('FEDIMMICH_INSTANCE_NAME', 'a.example');
    vi.stubEnv('FEDIMMICH_TRUSTED_INSTANCES', peer);
    vi.stubEnv('FEDIMMICH_ALLOW_HTTP', 'true');
  });

  const verifyReceived = async () => {
    const [request] = received;
    await verifyRequest(
      {
        method: request.method,
        targetUri: `http://${peer}${request.url}`,
        headers: request.headers as Record<string, string>,
        body: request.body,
      },
      key.publicKey,
    );
    return request;
  };

  it('sends a signed GET and returns the JSON answer', async () => {
    await expect(client.call(peer, { method: 'GET', path: '/hello' })).resolves.toEqual({ ok: true });

    const request = await verifyReceived();
    expect(request).toMatchObject({ method: 'GET', url: '/api/federation/v1/hello' });
    expect(request.headers['signature-input']).toContain('keyid="a.example"');
  });

  it('sends a signed POST with a JSON body', async () => {
    await client.call(peer, { method: 'POST', path: '/hello', body: { greeting: 'hi' } });

    const request = await verifyReceived();
    expect(request.headers['content-type']).toBe('application/json');
    expect(JSON.parse(request.body.toString())).toEqual({ greeting: 'hi' });
  });

  it.each([
    [reply(403, { message: 'x', code: 'not_listed' }), NotListedByPeerError],
    [reply(400, { message: 'x', code: 'unsupported_version' }), PeerVersionError],
    [reply(401, { message: 'x', code: 'bad_signature' }), PeerResponseError],
    [reply(500, { message: 'x' }), PeerResponseError],
    [(response: ServerResponse) => response.writeHead(200).end('not json'), PeerResponseError],
  ])('turns a refusal into a typed error (%#)', async (failure, type) => {
    respond = failure;

    await expect(client.call(peer, { method: 'GET', path: '/hello' })).rejects.toThrow(type);
  });

  it('reports the status of an error answer', async () => {
    respond = reply(500, { message: 'x' });

    await expect(client.call(peer, { method: 'GET', path: '/hello' })).rejects.toMatchObject({ status: 500 });
  });

  it('reports an unreachable peer', async () => {
    vi.stubEnv('FEDIMMICH_TRUSTED_INSTANCES', '127.0.0.1:1');

    await expect(client.call('127.0.0.1:1', { method: 'GET', path: '/hello' })).rejects.toThrow(PeerResponseError);
  });

  it('does not call an instance off the list', async () => {
    vi.stubEnv('FEDIMMICH_TRUSTED_INSTANCES', 'c.example');

    await expect(client.call(peer, { method: 'GET', path: '/hello' })).rejects.toThrow(InstanceNotTrustedError);
    expect(received).toEqual([]);
  });

  it('does not call anyone without an instance name', async () => {
    vi.stubEnv('FEDIMMICH_INSTANCE_NAME', undefined);

    await expect(client.call(peer, { method: 'GET', path: '/hello' })).rejects.toThrow(NoInstanceNameError);
    expect(received).toEqual([]);
  });
});
