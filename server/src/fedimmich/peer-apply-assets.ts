import { AssetStatus } from 'src/enum.js';
import { Batch, Data, Result, skip, written } from 'src/fedimmich/peer-apply-result.js';
import { AssetValues, PeerApplyRepository, Trx } from 'src/fedimmich/peer-apply.repository.js';
import { assetPathPeer } from 'src/fedimmich/peer-sync-line.js';
import { RemoteAlbumRepository } from 'src/fedimmich/remote-album.repository.js';

const date = (value: string | null) => (value === null ? null : new Date(value));

/** Asset and link lines. Rows owned by a local user are never written. */
export class PeerApplyAssets {
  constructor(
    private repository: PeerApplyRepository,
    private remoteAlbums: RemoteAlbumRepository,
  ) {}

  async asset({ trx, peer }: Batch, data: Data<'asset'>): Promise<Result> {
    const { id, ownerId } = data;
    const owner = await this.repository.getUser(ownerId, trx);
    if (!owner) {
      return skip('owner_missing');
    }
    if (owner.instance === null) {
      // The link line for it still applies.
      return 'unchanged';
    }
    const origin = owner.instance;
    const paths = [data.originalPath, ...data.files.map((file) => file.path)];
    if (paths.some((path) => assetPathPeer(path, id) !== origin)) {
      return skip('wrong_origin');
    }

    const existing = await this.repository.getAsset(id, trx);
    if (existing && existing.ownerId !== ownerId) {
      return skip('asset_id_taken');
    }
    if (await this.repository.hasChecksum(ownerId, data.checksum, id, trx)) {
      return skip('duplicate_checksum');
    }
    if (existing && origin !== peer && !(await this.repository.isVouched(id, peer, trx))) {
      return skip('not_vouched');
    }

    const values = await this.values(trx, data);
    let changed: boolean;
    if (existing) {
      changed = await this.repository.updateAsset(id, values, trx);
    } else {
      await this.repository.insertAsset({ ...values, id, ownerId }, trx);
      changed = true;
    }

    const files = await this.repository.writeFiles(id, data.files, trx);
    const exif = await this.repository.writeExif(
      id,
      data.exif && {
        ...data.exif,
        dateTimeOriginal: date(data.exif.dateTimeOriginal),
        modifyDate: date(data.exif.modifyDate),
      },
      trx,
    );
    const edits = await this.repository.writeEdits(id, data.edits, trx);
    return written(changed || files || exif || edits);
  }

  async link({ trx, peer }: Batch, { albumId, assetId }: Data<'link'>): Promise<Result> {
    if ((await this.remoteAlbums.getHome(albumId, trx)) !== peer) {
      return skip('album_not_homed_here');
    }
    if (!(await this.repository.getAsset(assetId, trx))) {
      return skip('asset_missing');
    }
    return written(await this.repository.link(albumId, assetId, trx));
  }

  async linkDelete({ trx, peer }: Batch, { albumId, assetId }: Data<'linkDelete'>): Promise<Result> {
    if ((await this.remoteAlbums.getHome(albumId, trx)) !== peer) {
      return skip('album_not_homed_here');
    }
    return written(await this.repository.unlink(albumId, assetId, trx));
  }

  private async values(trx: Trx, data: Data<'asset'>): Promise<AssetValues> {
    // Immich reaches a video half through its still, so a still may only name a video of the same owner.
    const video = data.livePhotoVideoId && (await this.repository.getAsset(data.livePhotoVideoId, trx));
    return {
      type: data.type,
      originalPath: data.originalPath,
      originalFileName: data.originalFileName,
      checksum: data.checksum,
      checksumAlgorithm: data.checksumAlgorithm,
      thumbhash: data.thumbhash,
      fileCreatedAt: new Date(data.fileCreatedAt),
      fileModifiedAt: new Date(data.fileModifiedAt),
      localDateTime: new Date(data.localDateTime),
      createdAt: new Date(data.createdAt),
      duration: data.duration,
      width: data.width,
      height: data.height,
      visibility: data.visibility,
      deletedAt: date(data.deletedAt),
      status: data.deletedAt ? AssetStatus.Trashed : AssetStatus.Active,
      livePhotoVideoId: video && video.ownerId === data.ownerId ? data.livePhotoVideoId : null,
      isEdited: data.isEdited,
      libraryId: null,
      isExternal: false,
      isOffline: false,
      isFavorite: false,
    };
  }
}
