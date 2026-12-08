import { GRANT_RENEW_MARGIN_MS, GrantHolder } from 'src/fedimmich/grant-holder.js';
import { GRANT_LIFETIME_MS } from 'src/fedimmich/grant.js';
import { PeerClient, PeerResponseError } from 'src/fedimmich/peer-client.js';

const START = Date.parse('2026-12-07T10:00:00.000Z');
const ALBUM = '0a1b2c3d-4e5f-6789-abcd-ef0123456789';
const OTHER_ALBUM = 'f0e1d2c3-b4a5-4968-8776-655443322110';

describe(GrantHolder.name, () => {
  let time: number;
  let issued: number;
  let call: ReturnType<typeof vi.fn>;
  let sut: GrantHolder;

  const answer = () => {
    issued++;
    return Promise.resolve({ grant: `grant-${issued}`, expiresAt: new Date(time + GRANT_LIFETIME_MS).toISOString() });
  };

  beforeEach(() => {
    time = START;
    issued = 0;
    call = vi.fn(answer);
    sut = new GrantHolder({ call } as unknown as PeerClient);
    sut.now = () => time;
  });

  it('asks the home for a grant for the album at the origin', async () => {
    await expect(sut.get('a.example', ALBUM, 'b.example')).resolves.toBe('grant-1');

    expect(call).toHaveBeenCalledWith('a.example', {
      method: 'POST',
      path: '/grants',
      body: { album: ALBUM, audience: 'b.example' },
    });
  });

  it('reuses a held grant', async () => {
    await sut.get('a.example', ALBUM, 'b.example');
    time += GRANT_LIFETIME_MS - GRANT_RENEW_MARGIN_MS - 1000;

    await expect(sut.get('a.example', ALBUM, 'b.example')).resolves.toBe('grant-1');
    expect(call).toHaveBeenCalledTimes(1);
  });

  it('asks again once the grant is within the margin of its expiry', async () => {
    await sut.get('a.example', ALBUM, 'b.example');
    time += GRANT_LIFETIME_MS - GRANT_RENEW_MARGIN_MS;

    await expect(sut.get('a.example', ALBUM, 'b.example')).resolves.toBe('grant-2');
  });

  it('sends one request for concurrent callers', async () => {
    const results = await Promise.all([
      sut.get('a.example', ALBUM, 'b.example'),
      sut.get('a.example', ALBUM, 'b.example'),
    ]);

    expect(results).toEqual(['grant-1', 'grant-1']);
    expect(call).toHaveBeenCalledTimes(1);
  });

  it('holds a grant per home, album and origin', async () => {
    await sut.get('a.example', ALBUM, 'b.example');
    await sut.get('c.example', ALBUM, 'b.example');
    await sut.get('a.example', OTHER_ALBUM, 'b.example');
    await sut.get('a.example', ALBUM, 'c.example');

    expect(call).toHaveBeenCalledTimes(4);
  });

  it('does not keep a failure', async () => {
    call.mockRejectedValueOnce(new PeerResponseError('down'));

    await expect(sut.get('a.example', ALBUM, 'b.example')).rejects.toThrow('down');
    await expect(sut.get('a.example', ALBUM, 'b.example')).resolves.toBe('grant-1');
  });

  it('asks again after forget', async () => {
    await sut.get('a.example', ALBUM, 'b.example');
    sut.forget('a.example', ALBUM, 'b.example');

    await expect(sut.get('a.example', ALBUM, 'b.example')).resolves.toBe('grant-2');
  });

  it.each([{}, { grant: 'x' }, { grant: 'x', expiresAt: 'soon' }, { grant: '', expiresAt: new Date().toISOString() }])(
    'refuses a malformed answer (%#)',
    async (malformed) => {
      call.mockResolvedValueOnce(malformed);

      await expect(sut.get('a.example', ALBUM, 'b.example')).rejects.toThrow(PeerResponseError);
    },
  );

  it('drops expired grants when it stores one', async () => {
    await sut.get('a.example', ALBUM, 'b.example');
    time += GRANT_LIFETIME_MS;
    await sut.get('a.example', OTHER_ALBUM, 'b.example');

    expect((sut as unknown as { held: Map<string, unknown> }).held.size).toBe(1);
  });
});
