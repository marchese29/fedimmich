import { AlbumUserRole } from 'src/enum.js';
import { Batch, Data, Result, skip, written } from 'src/fedimmich/peer-apply-result.js';
import { AlbumValues, PeerApplyRepository } from 'src/fedimmich/peer-apply.repository.js';
import { RemoteAlbumRepository } from 'src/fedimmich/remote-album.repository.js';

/** Album, member lines: written only for albums whose home is the peer. */
export class PeerApplyAlbums {
  constructor(
    private repository: PeerApplyRepository,
    private remoteAlbums: RemoteAlbumRepository,
  ) {}

  async album({ trx, peer }: Batch, data: Data<'album'>): Promise<Result> {
    const { id, thumbnailAssetId } = data;
    const values: AlbumValues = {
      albumName: data.name,
      description: data.description,
      createdAt: new Date(data.createdAt),
      albumThumbnailAssetId:
        thumbnailAssetId && (await this.repository.assetExists(thumbnailAssetId, trx)) ? thumbnailAssetId : null,
      isActivityEnabled: data.isActivityEnabled,
      order: data.order,
    };

    // The home is recorded when the album is created, before any member line arrives.
    const home = await this.remoteAlbums.getHome(id, trx);
    if (home === undefined) {
      if (await this.repository.albumExists(id, trx)) {
        return skip('album_not_homed_here');
      }
      await this.repository.insertAlbum({ id, ...values }, trx);
      await this.remoteAlbums.create(id, peer, trx);
      return 'applied';
    }
    if (home !== peer) {
      return skip('album_not_homed_here');
    }
    return written(await this.repository.updateAlbum(id, values, trx));
  }

  async albumDelete(batch: Batch, { albumId }: Data<'albumDelete'>): Promise<Result> {
    if (!(await this.isHomedAtPeer(batch, albumId))) {
      return skip('album_not_homed_here', true);
    }
    await this.repository.removeAlbum(albumId, batch.trx);
    return 'applied';
  }

  async member(batch: Batch, { albumId, userId, role }: Data<'member'>): Promise<Result> {
    const { trx, peer } = batch;
    if (!(await this.isHomedAtPeer(batch, albumId))) {
      return skip('album_not_homed_here');
    }
    const user = await this.repository.getUser(userId, trx);
    if (!user) {
      return skip('user_missing');
    }
    if (
      role === AlbumUserRole.Owner &&
      (user.instance !== peer || (await this.repository.hasOtherOwner(albumId, userId, trx)))
    ) {
      return skip('owner_not_from_home');
    }
    return written(await this.repository.upsertMember(albumId, userId, role, trx));
  }

  async memberDelete(batch: Batch, { albumId, userId }: Data<'memberDelete'>): Promise<Result> {
    const { trx } = batch;
    if (!(await this.isHomedAtPeer(batch, albumId))) {
      return skip('album_not_homed_here');
    }
    const role = await this.repository.getRole(albumId, userId, trx);
    if (role === undefined) {
      return 'unchanged';
    }
    // Deleting the owner row would let Immich's trigger drop the album without cleaning up its assets.
    if (role === AlbumUserRole.Owner) {
      await this.repository.removeAlbum(albumId, trx);
      return 'applied';
    }
    await this.repository.deleteMember(albumId, userId, trx);
    if (!(await this.repository.hasLocalMember(albumId, trx))) {
      await this.repository.removeAlbum(albumId, trx);
    }
    return 'applied';
  }

  private async isHomedAtPeer({ trx, peer }: Batch, albumId: string): Promise<boolean> {
    return (await this.remoteAlbums.getHome(albumId, trx)) === peer;
  }
}
