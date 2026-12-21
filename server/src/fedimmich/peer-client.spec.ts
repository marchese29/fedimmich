import { generateKeyPairSync } from 'node:crypto';
import { IncomingMessage, Server, ServerResponse, createServer } from 'node:http';
import { AddressInfo } from 'node:net';
import { Readable } from 'node:stream';
import { InstanceKeyRepository } from 'src/fedimmich/instance-key.repository.js';
import {
  BadGrantByPeerError,
  InstanceNotTrustedError,
  NoFileByPeerError,
  NoGrantByPeerError,
  NoInstanceNameError,
  NotListedByPeerError,
  PeerClient,
  PeerResponseError,
  PeerVersionError,
  WriteRefusedByPeerError,
} from 'src/fedimmich/peer-client.js';
import { verifyRequest } from 'src/fedimmich/signature.js';

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Writes each part in turn, waiting `gapMs` before it, then ends the response. */
const writes =
  (parts: (string | Buffer)[], gapMs = 0, end = true) =>
  async (response: ServerResponse) => {
    response.writeHead(200, { 'Content-Type': 'application/x-ndjson' });
    for (const part of parts) {
      await pause(gapMs);
      response.write(part);
    }
    if (end) {
      response.end();
    }
  };

type Received = { method: string; url: string; headers: IncomingMessage['headers']; body: Buffer };

const reply = (status: number, body: unknown) => (response: ServerResponse) => {
  response.writeHead(status, { 'Content-Type': 'application/json' });
  response.end(JSON.stringify(body));
};

const HELLO = { name: 'b.example', peer: 'a.example' };
const GRANT_HELLO = { name: 'b.example', holder: 'a.example', issuer: 'c.example', album: 'x' };
const GRANT = { grant: 'token', expiresAt: '2026-12-06T13:00:00.000Z' };

describe(PeerClient.name, () => {
  const key = generateKeyPairSync('ed25519');
  const client = new PeerClient({ getOrCreate: () => Promise.resolve(key) } as unknown as InstanceKeyRepository);
  let server: Server;
  let peer: string;
  let received: Received[];
  let respond: (response: ServerResponse) => void | Promise<void>;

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
        void respond(response);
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
    respond = reply(200, HELLO);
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

  const hello = () => client.forInstance(peer).hello();
  const get = () => client.forInstance(peer).assetFile('x', 'thumbnail-1.webp', 'token');
  const sync = (signal?: AbortSignal) => client.forInstance(peer).sync([], signal);
  const update = () => client.forInstance(peer).updateAlbum('album', { userId: 'bob', name: 'Holiday' });
  const collect = async (signal?: AbortSignal) => {
    const values: unknown[] = await Array.fromAsync(sync(signal));
    return values;
  };

  it('sends a signed GET and returns the JSON answer', async () => {
    await expect(hello()).resolves.toEqual(HELLO);

    const request = await verifyReceived();
    expect(request).toMatchObject({ method: 'GET', url: '/api/federation/v1/hello' });
    expect(request.headers['signature-input']).toContain('keyid="a.example"');
  });

  it('sends a signed POST with a JSON body', async () => {
    respond = reply(200, GRANT);

    await expect(client.forInstance(peer).grant('album', 'c.example')).resolves.toEqual(GRANT);

    const request = await verifyReceived();
    expect(request).toMatchObject({ method: 'POST', url: '/api/federation/v1/grants' });
    expect(request.headers['content-type']).toBe('application/json');
    expect(JSON.parse(request.body.toString())).toEqual({ album: 'album', audience: 'c.example' });
  });

  it.each([
    ['hello', {}],
    ['hello', { name: 'b.example', peer: 1 }],
    ['helloGrant', { ...GRANT_HELLO, album: undefined }],
    ['grant', {}],
    ['grant', { grant: 'x' }],
    ['grant', { grant: 'x', expiresAt: 'soon' }],
    ['grant', { ...GRANT, grant: '' }],
  ] as const)('refuses a malformed answer to %s (%#)', async (route, answer) => {
    respond = reply(200, answer);
    const to = client.forInstance(peer);
    const calls = { hello: () => to.hello(), helloGrant: () => to.helloGrant('t'), grant: () => to.grant('a', 'b') };

    await expect(calls[route]()).rejects.toThrow(PeerResponseError);
    await expect(calls[route]()).rejects.toThrow(/malformed/);
  });

  it.each([
    [reply(403, { message: 'x', code: 'not_listed' }), NotListedByPeerError],
    [reply(400, { message: 'x', code: 'unsupported_version' }), PeerVersionError],
    [reply(403, { message: 'x', code: 'no_grant' }), NoGrantByPeerError],
    [reply(401, { message: 'x', code: 'bad_signature' }), PeerResponseError],
    [reply(500, { message: 'x' }), PeerResponseError],
    [(response: ServerResponse) => response.writeHead(200).end('not json'), PeerResponseError],
  ])('turns a refusal into a typed error (%#)', async (failure, type) => {
    respond = failure;

    await expect(hello()).rejects.toThrow(type);
  });

  it('reports the status of an error answer', async () => {
    respond = reply(500, { message: 'x' });

    await expect(hello()).rejects.toMatchObject({ status: 500 });
  });

  it('reports an unreachable peer', async () => {
    vi.stubEnv('FEDIMMICH_TRUSTED_INSTANCES', '127.0.0.1:1');

    await expect(client.forInstance('127.0.0.1:1').hello()).rejects.toThrow(PeerResponseError);
  });

  it('does not call an instance off the list', async () => {
    vi.stubEnv('FEDIMMICH_TRUSTED_INSTANCES', 'c.example');

    await expect(hello()).rejects.toThrow(InstanceNotTrustedError);
    expect(received).toEqual([]);
  });

  it('calls an instance off the list with a grant, in its header', async () => {
    vi.stubEnv('FEDIMMICH_TRUSTED_INSTANCES', 'c.example');

    respond = reply(200, GRANT_HELLO);

    await expect(client.forInstance(peer).helloGrant('token')).resolves.toEqual(GRANT_HELLO);

    const request = await verifyReceived();
    expect(request).toMatchObject({ method: 'GET', url: '/api/federation/v1/hello/grant' });
    expect(request.headers['fedimmich-grant']).toBe('token');
  });

  it('does not call anyone without an instance name', async () => {
    vi.stubEnv('FEDIMMICH_INSTANCE_NAME', undefined);

    await expect(hello()).rejects.toThrow(NoInstanceNameError);
    expect(received).toEqual([]);
  });

  describe('updateAlbum', () => {
    it('sends a signed PATCH and takes an answer with no body', async () => {
      respond = (response) => void response.writeHead(204).end();

      await expect(update()).resolves.toBeUndefined();

      const request = await verifyReceived();
      expect(request).toMatchObject({ method: 'PATCH', url: '/api/federation/v1/albums/album' });
      expect(JSON.parse(request.body.toString())).toEqual({ userId: 'bob', name: 'Holiday' });
    });

    it('raises write_refused as a refusal', async () => {
      respond = reply(403, { message: 'The write was refused', code: 'write_refused' });

      await expect(update()).rejects.toThrow(WriteRefusedByPeerError);
    });

    it.each([
      [400, { message: 'Not found or no album.update access' }],
      [401, { message: 'The request signature was not accepted', code: 'bad_signature' }],
    ])('reports what a %i answer said', async (status, body) => {
      respond = reply(status, body);

      await expect(update()).rejects.toMatchObject({ constructor: PeerResponseError, status, answer: body });
    });

    it('reports no answer for a body that is not JSON', async () => {
      respond = (response) => void response.writeHead(404).end('<html>');

      await expect(update()).rejects.toMatchObject({ status: 404, answer: undefined });
    });
  });

  describe('addAlbumAssets', () => {
    const write = { userId: 'bob', assets: [{ assetId: 'a1', assetInstance: 'a.example' }], lines: [] };
    const add = () => client.forInstance(peer).addAlbumAssets('album', write);

    it('sends a signed POST with the write as its body and returns the parsed answer', async () => {
      const answer = { results: [{ success: false, error: 'no_permission' }] };
      respond = reply(200, answer);

      await expect(add()).resolves.toEqual(answer);

      const request = await verifyReceived();
      expect(request).toMatchObject({ method: 'POST', url: '/api/federation/v1/albums/album/assets' });
      expect(JSON.parse(request.body.toString())).toEqual(write);
    });

    it.each([{}, { results: [{ success: 'yes' }] }, { results: [{ success: false, error: 'broken' }] }])(
      'refuses a malformed answer (%#)',
      async (answer) => {
        respond = reply(200, answer);

        await expect(add()).rejects.toThrow(PeerResponseError);
        await expect(add()).rejects.toThrow(/malformed/);
      },
    );
  });

  describe('removals and role changes', () => {
    const member = { userId: 'carol', instance: 'c.example' };

    it.each([
      [
        'removeAlbumAssets',
        'POST',
        '/assets/remove',
        { userId: 'bob', assets: [{ assetId: 'a1', assetInstance: 'a.example' }] },
      ],
      ['addAlbumMembers', 'POST', '/members', { userId: 'bob', members: [{ ...member, role: 'editor' }] }],
      ['removeAlbumMember', 'POST', '/members/remove', { userId: 'bob', member }],
      ['updateAlbumMember', 'PATCH', '/members', { userId: 'bob', member, role: 'editor' }],
    ] as const)('%s sends a signed %s with the write as its body', async (method, httpMethod, path, write) => {
      respond = (response) => void response.writeHead(204).end();

      const call = client.forInstance(peer)[method].bind(client.forInstance(peer)) as (
        id: string,
        write: unknown,
      ) => Promise<void>;

      await expect(call('album', write)).resolves.toBeUndefined();

      const request = await verifyReceived();
      expect(request).toMatchObject({ method: httpMethod, url: `/api/federation/v1/albums/album${path}` });
      expect(JSON.parse(request.body.toString())).toEqual(write);
    });
  });

  describe('activities', () => {
    const ID = '6f1d6a0e-7c0a-4f8e-9a53-0d2b1d0f4c11';
    const user = { instance: 'a.example', userId: ID };
    const activity = {
      id: ID,
      createdAt: '2026-12-20T10:00:00.000Z',
      type: 'comment',
      comment: 'hi',
      user,
      asset: null,
    };

    it.each([
      [
        'searchActivities',
        '/activities/search',
        { userId: ID },
        { activities: [activity] },
        { activities: [{ ...activity, type: 'shout' }] },
      ],
      ['activityStatistics', '/activities/statistics', { userId: ID }, { comments: 1, likes: 2 }, { comments: -1 }],
      [
        'createActivity',
        '/activities',
        { userId: ID, type: 'comment', comment: 'hi' },
        { duplicate: false, activity },
        { duplicate: 'no', activity },
      ],
    ] as const)('%s sends a signed POST and returns the parsed answer', async (method, path, write, answer, bad) => {
      const call = client.forInstance(peer)[method].bind(client.forInstance(peer)) as (
        id: string,
        write: unknown,
      ) => Promise<unknown>;
      respond = reply(200, answer);

      await expect(call('album', write)).resolves.toEqual(answer);

      const request = await verifyReceived();
      expect(request).toMatchObject({ method: 'POST', url: `/api/federation/v1/albums/album${path}` });
      expect(JSON.parse(request.body.toString())).toEqual(write);

      respond = reply(200, bad);
      await expect(call('album', write)).rejects.toThrow(/malformed/);
    });

    it('deleteActivity sends a signed POST with the write as its body', async () => {
      respond = (response) => void response.writeHead(204).end();

      await expect(client.forInstance(peer).deleteActivity('album', ID, { userId: 'bob' })).resolves.toBeUndefined();

      const request = await verifyReceived();
      expect(request).toMatchObject({
        method: 'POST',
        url: `/api/federation/v1/albums/album/activities/${ID}/delete`,
      });
      expect(JSON.parse(request.body.toString())).toEqual({ userId: 'bob' });
    });
  });

  describe('bytes', () => {
    const DATA = Buffer.from('thumbnail bytes');

    const file =
      (data = DATA) =>
      (response: ServerResponse) => {
        response.writeHead(200, { 'Content-Type': 'image/webp', 'Content-Length': data.length });
        response.end(data);
      };

    const read = async (stream: Readable) => Buffer.concat(await Array.fromAsync(stream as AsyncIterable<Buffer>));

    beforeAll(() => {
      client.bytesSilenceMs = 200;
    });

    it('returns the bytes and their length, unencoded', async () => {
      respond = file();

      const { stream, length } = await get();

      expect(length).toBe(DATA.length);
      await expect(read(stream)).resolves.toEqual(DATA);
      const sent = await verifyReceived();
      expect(sent).toMatchObject({ method: 'GET', url: '/api/federation/v1/assets/x/thumbnail-1.webp' });
      expect(sent.headers['accept-encoding']).toBe('identity');
    });

    it('reads an avatar without a grant', async () => {
      respond = file();

      const { stream } = await client.forInstance(peer).avatar('u');

      await expect(read(stream)).resolves.toEqual(DATA);
      const sent = await verifyReceived();
      expect(sent).toMatchObject({ method: 'GET', url: '/api/federation/v1/users/u/avatar' });
      expect(sent.headers['fedimmich-grant']).toBeUndefined();
    });

    it('returns an empty file', async () => {
      respond = file(Buffer.alloc(0));

      const { stream, length } = await get();

      expect(length).toBe(0);
      await expect(read(stream)).resolves.toEqual(Buffer.alloc(0));
    });

    it('calls an instance off the list with the grant in its header', async () => {
      vi.stubEnv('FEDIMMICH_TRUSTED_INSTANCES', 'c.example');
      respond = file();

      const { stream } = await get();
      await read(stream);

      const sent = await verifyReceived();
      expect(sent.headers['fedimmich-grant']).toBe('token');
    });

    it.each([
      [reply(404, { message: 'x', code: 'no_file' }), NoFileByPeerError],
      [reply(401, { message: 'x', code: 'bad_grant' }), BadGrantByPeerError],
      [reply(401, { message: 'x', code: 'bad_signature' }), PeerResponseError],
    ])('turns a refusal into a typed error (%#)', async (failure, type) => {
      respond = failure;

      await expect(get()).rejects.toThrow(type);
    });

    it('refuses an answer with no length', async () => {
      respond = writes(['chunked']);

      await expect(get()).rejects.toThrow(/no length/);
    });

    it('fails when the peer sends no headers', async () => {
      respond = () => {};

      await expect(get()).rejects.toThrow(/went silent/);
    });

    it('errors the stream when the peer stalls partway', async () => {
      respond = (response) => {
        response.writeHead(200, { 'Content-Length': DATA.length });
        response.write(DATA.subarray(0, 4));
      };

      const { stream } = await get();

      await expect(read(stream)).rejects.toThrow();
    });

    it('does not count total time, only silence', async () => {
      const parts = Array.from({ length: 5 }, (_, i) => Buffer.from(`part${i}`));
      respond = async (response) => {
        response.writeHead(200, { 'Content-Length': Buffer.concat(parts).length });
        for (const part of parts) {
          await pause(100);
          response.write(part);
        }
        response.end();
      };

      const { stream } = await get();

      await expect(read(stream)).resolves.toEqual(Buffer.concat(parts));
    });

    it('closes the request when the stream is destroyed', async () => {
      let closed = false;
      respond = (response) => {
        response.on('close', () => {
          closed = true;
        });
        response.writeHead(200, { 'Content-Length': 1000 });
        response.write(DATA);
      };

      const { stream } = await get();
      stream.destroy();

      await vi.waitFor(() => expect(closed).toBe(true));
    });
  });

  describe('stream', () => {
    beforeAll(() => {
      client.silenceMs = 200;
    });

    it('yields one value per line', async () => {
      respond = writes(['{"a":1}\n{"b":2}\n']);

      await expect(collect()).resolves.toEqual([{ a: 1 }, { b: 2 }]);
      expect(received[0]).toMatchObject({ method: 'POST', url: '/api/federation/v1/sync' });
    });

    it('joins a line split across chunks, and a last line with no newline', async () => {
      respond = writes(['{"a":', '1}\n{"b"', ':2}'], 5);

      await expect(collect()).resolves.toEqual([{ a: 1 }, { b: 2 }]);
    });

    it('joins a multi-byte character split across chunks', async () => {
      const bytes = Buffer.from('{"name":"héllo €"}\n');
      const middle = bytes.indexOf(0xc3) + 1;
      respond = writes([bytes.subarray(0, middle), bytes.subarray(middle)], 5);

      await expect(collect()).resolves.toEqual([{ name: 'héllo €' }]);
    });

    it('fails when the peer goes silent', async () => {
      respond = writes(['{"a":1}\n'], 0, false);

      await expect(collect()).rejects.toThrow(/went silent/);
    });

    it('fails when the peer sends no headers', async () => {
      respond = () => {};

      await expect(collect()).rejects.toThrow(/went silent/);
    });

    it('does not count the time the consumer takes', async () => {
      respond = writes(['{"a":1}\n{"b":2}\n'], 0);
      const values: unknown[] = [];

      for await (const value of sync()) {
        await pause(400);
        values.push(value);
      }

      expect(values).toEqual([{ a: 1 }, { b: 2 }]);
    });

    it('does not count the time the consumer takes while the peer waits on it', async () => {
      const line = `${JSON.stringify({ pad: 'x'.repeat(1000) })}\n`;
      const count = 20_000;
      let flushedAt = 0;
      respond = (response) => {
        response.on('finish', () => (flushedAt = Date.now()));
        response.writeHead(200);
        response.end(line.repeat(count));
      };
      let pausedUntil = 0;
      let seen = 0;

      for await (const value of sync()) {
        if (seen === 0) {
          await pause(600);
          pausedUntil = Date.now();
        }
        expect(value).toEqual({ pad: 'x'.repeat(1000) });
        seen++;
      }

      expect(flushedAt).toBeGreaterThanOrEqual(pausedUntil);
      expect(seen).toBe(count);
    });

    it('fails on a line that is not JSON', async () => {
      respond = writes(['{"a":1}\nnope\n']);

      const values: unknown[] = [];
      await expect(
        (async () => {
          for await (const value of sync()) {
            values.push(value);
          }
        })(),
      ).rejects.toThrow(PeerResponseError);
      expect(values).toEqual([{ a: 1 }]);
    });

    it('turns a refusal into a typed error', async () => {
      respond = reply(403, { message: 'x', code: 'not_listed' });

      await expect(collect()).rejects.toThrow(NotListedByPeerError);
    });

    it('stops when the caller aborts', async () => {
      respond = writes(['{"a":1}\n'], 0, false);
      const controller = new AbortController();
      const values: unknown[] = [];

      const done = (async () => {
        for await (const value of sync(controller.signal)) {
          values.push(value);
          controller.abort();
        }
      })();

      await expect(done).rejects.toThrow(PeerResponseError);
      expect(values).toEqual([{ a: 1 }]);
    });

    it('does not start when the signal is already aborted', async () => {
      respond = writes(['{"a":1}\n']);

      await expect(collect(AbortSignal.abort())).rejects.toThrow(PeerResponseError);
    });

    it('closes the request when the consumer stops early', async () => {
      let closed = false;
      respond = async (response) => {
        response.on('close', () => {
          closed = true;
        });
        await writes(['{"a":1}\n'], 0, false)(response);
      };

      for await (const value of sync()) {
        expect(value).toEqual({ a: 1 });
        break;
      }

      await vi.waitFor(() => expect(closed).toBe(true));
    });
  });
});
