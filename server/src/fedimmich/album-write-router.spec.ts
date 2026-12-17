import { BadGatewayException, BadRequestException } from '@nestjs/common';
import { Kysely } from 'kysely';
import { AlbumWriteRouter } from 'src/fedimmich/album-write-router.js';
import { PeerClient, PeerResponseError, WriteRefusedByPeerError } from 'src/fedimmich/peer-client.js';
import { RemoteAlbumRepository } from 'src/fedimmich/remote-album.repository.js';
import { RemoteAssetRepository } from 'src/fedimmich/remote-asset.repository.js';
import { ShadowUserRepository } from 'src/fedimmich/shadow-user.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { DB } from 'src/schema/index.js';

const HOME = { instance: 'a.example', remoteId: 'album' };

describe(AlbumWriteRouter.name, () => {
  const router = new AlbumWriteRouter(
    {} as Kysely<DB>,
    new RemoteAlbumRepository(),
    new RemoteAssetRepository(),
    {} as ShadowUserRepository,
    { forInstance: () => ({}) } as unknown as PeerClient,
    { setContext: vi.fn(), warn: vi.fn() } as unknown as LoggingRepository,
  );
  const failWith = (error: Error) => router.send(HOME, () => Promise.reject(error));

  it.each([
    [new WriteRefusedByPeerError('x'), "The album's instance refused the write"],
    [new PeerResponseError('x', 400, undefined, { message: 'Invalid album thumbnail' }), 'Invalid album thumbnail'],
  ])('shows a refusal by the home as a 400 (%#)', async (error, message) => {
    await expect(failWith(error)).rejects.toThrow(new BadRequestException(message));
  });

  it.each([
    new PeerResponseError('x', 401, undefined, { message: 'No', code: 'bad_signature' }),
    new PeerResponseError('x', 404),
    new PeerResponseError('x', 500, undefined, { message: 'Internal server error' }),
    new PeerResponseError('x'),
  ])('shows any other failure of the exchange as a 502 (%#)', async (error) => {
    await expect(failWith(error)).rejects.toThrow(BadGatewayException);
  });

  it('passes on an error that is not about the exchange', async () => {
    const error = new Error('bug');

    await expect(failWith(error)).rejects.toBe(error);
  });
});
