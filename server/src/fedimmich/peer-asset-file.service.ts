import { Injectable } from '@nestjs/common';
import { Kysely } from 'kysely';
import { InjectKysely } from 'nestjs-kysely';
import { CacheControl } from 'src/enum.js';
import { parseFedimmichSettings } from 'src/fedimmich/config.js';
import { NoFileException } from 'src/fedimmich/federation-api.js';
import type { GrantedAccess } from 'src/fedimmich/grant.guard.js';
import { originalFileName, parseRemoteFileName } from 'src/fedimmich/peer-sync-payload.js';
import { RemoteAlbumRepository } from 'src/fedimmich/remote-album.repository.js';
import { isRemote } from 'src/fedimmich/uri.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { DB } from 'src/schema/index.js';
import { ImmichFileResponse } from 'src/utils/file.js';
import { mimeTypes } from 'src/utils/mime-types.js';

type Tables = {
  fedimmich_shadow_user: { userId: string };
  fedimmich_remote_album: { albumId: string };
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Finds the file a grant holder asks for. Every refusal is the same `NoFileException`. */
@Injectable()
export class PeerAssetFileService {
  private db: Kysely<DB & Tables>;

  constructor(
    @InjectKysely() db: Kysely<DB>,
    private remoteAlbums: RemoteAlbumRepository,
    private logger: LoggingRepository,
  ) {
    this.db = db.withTables<Tables>();
    this.logger.setContext(PeerAssetFileService.name);
  }

  async find(grant: GrantedAccess, assetId: string, file: string): Promise<ImmichFileResponse> {
    const refuse = (reason: string): never => {
      this.logger.warn(`Refused ${grant.holder} the file ${assetId}/${file}: ${reason}`);
      throw new NoFileException();
    };

    if (!UUID_RE.test(assetId) || !UUID_RE.test(grant.album)) {
      return refuse('not an ID');
    }
    const albumId = await this.findAlbum(grant);
    if (!albumId) {
      return refuse(`no album ${grant.album} from ${grant.issuer}`);
    }
    const asset = await this.findAsset(albumId, assetId);
    if (!asset) {
      return refuse(`not in album ${albumId}`);
    }
    const path = await this.findPath(assetId, asset.originalPath, file);
    if (path === undefined) {
      return refuse('no such file');
    }
    if (isRemote(path)) {
      return refuse('the file is not on this instance');
    }
    return new ImmichFileResponse({ path, contentType: mimeTypes.lookup(path), cacheControl: CacheControl.None });
  }

  /** The issuer's album here: a local album if this instance issued the grant, else the copy of the issuer's. */
  private async findAlbum({ issuer, album }: GrantedAccess): Promise<string | undefined> {
    if (issuer !== parseFedimmichSettings().instanceName) {
      return this.remoteAlbums.find(this.db, issuer, album);
    }
    const remote = await this.db
      .selectFrom('fedimmich_remote_album')
      .select('albumId')
      .where('albumId', '=', album)
      .executeTakeFirst();
    return remote ? undefined : album;
  }

  /** As Immich's album access: in the album, or the video of a live photo that is. */
  private findAsset(albumId: string, assetId: string) {
    return this.db
      .selectFrom('asset')
      .leftJoin('fedimmich_shadow_user', 'fedimmich_shadow_user.userId', 'asset.ownerId')
      .select('asset.originalPath')
      .where('asset.id', '=', assetId)
      .where('asset.deletedAt', 'is', null)
      .where('fedimmich_shadow_user.userId', 'is', null)
      .where((eb) =>
        eb.exists(
          eb
            .selectFrom('album_asset')
            .innerJoin('album', 'album.id', 'album_asset.albumId')
            .innerJoin('asset as linked', 'linked.id', 'album_asset.assetId')
            .where('album.id', '=', albumId)
            .where('album.deletedAt', 'is', null)
            .where('linked.deletedAt', 'is', null)
            .where((eb) =>
              eb.or([eb('linked.id', '=', eb.ref('asset.id')), eb('linked.livePhotoVideoId', '=', eb.ref('asset.id'))]),
            ),
        ),
      )
      .executeTakeFirst();
  }

  private async findPath(assetId: string, originalPath: string, file: string): Promise<string | undefined> {
    if (originalFileName(originalPath) === file) {
      return originalPath;
    }
    const wanted = parseRemoteFileName(file);
    if (!wanted) {
      return;
    }
    const row = await this.db
      .selectFrom('asset_file')
      .select('path')
      .where('assetId', '=', assetId)
      .where('type', '=', wanted.type)
      .where('isEdited', '=', wanted.isEdited)
      .executeTakeFirst();
    return row?.path;
  }
}
