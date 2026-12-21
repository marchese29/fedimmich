import { BadGatewayException, BadRequestException, Inject, Injectable } from '@nestjs/common';
import { Kysely } from 'kysely';
import { chunk } from 'lodash-es';
import { InjectKysely } from 'nestjs-kysely';
import {
  AddUsersDto,
  AlbumResponseDto,
  AlbumsAddAssetsDto,
  AlbumsAddAssetsResponseDto,
  CreateAlbumDto,
  UpdateAlbumDto,
  UpdateAlbumUserDto,
} from 'src/dtos/album.dto.js';
import { BulkIdErrorReason, BulkIdResponseDto, BulkIdsDto } from 'src/dtos/asset-ids.response.dto.js';
import { AuthDto } from 'src/dtos/auth.dto.js';
import { AlbumUserRole, Permission } from 'src/enum.js';
import { AlbumAssetRepository } from 'src/fedimmich/album-asset.repository.js';
import { AlbumInviterRepository } from 'src/fedimmich/album-inviter.repository.js';
import { AlbumWriteRouter } from 'src/fedimmich/album-write-router.js';
import { isThisInstance, thisInstanceName } from 'src/fedimmich/config.js';
import { RemoteRef } from 'src/fedimmich/peer-sync-base.js';
import { AssetLine, assetLinesOf } from 'src/fedimmich/peer-sync-payload.js';
import { PeerSyncRepository } from 'src/fedimmich/peer-sync.repository.js';
import { MAX_ASSETS_PER_ADD, MAX_ASSETS_PER_WRITE, MAX_MEMBERS_PER_ADD } from 'src/fedimmich/peer-write.js';
import { RemoteAlbumRepository } from 'src/fedimmich/remote-album.repository.js';
import { AssetOrigin, RemoteAssetRepository } from 'src/fedimmich/remote-asset.repository.js';
import { UserOrigin } from 'src/fedimmich/shadow-user.repository.js';
import { DB } from 'src/schema/index.js';
import { AlbumService } from 'src/services/album.service.js';

const INDIRECT_USER_REFUSAL = 'Cannot share with a user of a server that is not trusted';

/** `unsendable`: the user's own assets that no line can name, refused without asking the home. */
type AddSelection = { localIds: string[]; assets: AssetOrigin[]; lines: AssetLine[]; unsendable: Set<string> };

/**
Immich's `AlbumService`, used in its place. A write to an album of another instance goes there first,
and is made to the local copy only once the home accepts it.
*/
@Injectable()
export class RoutedAlbumService extends AlbumService {
  // Properties, so that the constructor stays Immich's.
  @Inject(AlbumAssetRepository) private albumAssetRepository!: AlbumAssetRepository;
  @Inject(AlbumInviterRepository) private albumInviterRepository!: AlbumInviterRepository;
  @Inject(AlbumWriteRouter) private albumWriteRouter!: AlbumWriteRouter;
  @InjectKysely() private db!: Kysely<DB>;
  @Inject(PeerSyncRepository) private peerSyncRepository!: PeerSyncRepository;
  @Inject(RemoteAlbumRepository) private remoteAlbumRepository!: RemoteAlbumRepository;
  @Inject(RemoteAssetRepository) private remoteAssetRepository!: RemoteAssetRepository;

  private async refuseIndirect(userIds: string[]): Promise<void> {
    if (await this.shadowUserRepository.hasIndirect(userIds)) {
      throw new BadRequestException(INDIRECT_USER_REFUSAL);
    }
  }

  /** A photo of a user of another instance is left out unless its owner is among the album's users. */
  override async create(auth: AuthDto, dto: CreateAlbumDto): Promise<AlbumResponseDto> {
    const memberIds = (dto.albumUsers ?? []).map(({ userId }) => userId);
    await this.refuseIndirect(memberIds);
    const refused = await this.albumAssetRepository.getRemoteAssetIdsOfNonMembers(dto.assetIds ?? [], memberIds);
    if (refused.size > 0) {
      return super.create(auth, { ...dto, assetIds: dto.assetIds?.filter((id) => !refused.has(id)) });
    }
    return super.create(auth, dto);
  }

  override async update(auth: AuthDto, id: string, dto: UpdateAlbumDto): Promise<AlbumResponseDto> {
    const home = await this.albumWriteRouter.homeOf(id);
    if (home) {
      const coverId = dto.albumThumbnailAssetId;
      const origins = coverId
        ? await this.remoteAssetRepository.originsOf(this.db, [coverId])
        : new Map<string, AssetOrigin>();
      const cover = coverId ? origins.get(coverId) : undefined;
      // A cover that names no asset is refused by `super.update`, so the home is not changed.
      if (!coverId || cover) {
        await this.albumWriteRouter.send(home, (peer) =>
          peer.updateAlbum(home.remoteId, {
            userId: auth.user.id,
            name: dto.albumName,
            description: dto.description,
            order: dto.order,
            isActivityEnabled: dto.isActivityEnabled,
            thumbnailAssetId: cover?.assetId,
            thumbnailAssetInstance: cover?.assetInstance,
          }),
        );
      }
    }
    return super.update(auth, id, dto);
  }

  /**
  A selection goes in requests of a bounded size. A failure part-way keeps what was already added.
  The home is sent the acting user's own assets with their lines, and the others by their origin.
  */
  override async addAssets(auth: AuthDto, id: string, dto: BulkIdsDto): Promise<BulkIdResponseDto[]> {
    const home = await this.albumWriteRouter.homeOf(id);
    if (!home) {
      return this.addAssetsToLocalAlbum(auth, id, dto);
    }
    // So that no photo's metadata leaves for an album the user cannot add to.
    await this.requireAccess({ auth, permission: Permission.AlbumAssetCreate, ids: [id] });
    const results: BulkIdResponseDto[] = [];
    for (const ids of chunk(dto.ids, MAX_ASSETS_PER_ADD)) {
      const selection = await this.selectionOf(auth, ids);
      results.push(...(await this.addToHome(auth, id, home, ids, selection)));
    }
    return results;
  }

  override async addAssetsToAlbums(auth: AuthDto, dto: AlbumsAddAssetsDto): Promise<AlbumsAddAssetsResponseDto> {
    const allowedAlbumIds = await this.checkAccess({
      auth,
      permission: Permission.AlbumAssetCreate,
      ids: dto.albumIds,
    });
    const remote: { albumId: string; home: RemoteRef }[] = [];
    const local: string[] = [];
    for (const albumId of allowedAlbumIds) {
      const home = await this.albumWriteRouter.homeOf(albumId);
      if (home) {
        remote.push({ albumId, home });
      } else {
        local.push(albumId);
      }
    }
    const refusedByAlbum = await this.albumAssetRepository.getRemoteAssetIdsOfNonMembersByAlbum(local, dto.assetIds);
    if (remote.length === 0 && refusedByAlbum.size === 0) {
      return super.addAssetsToAlbums(auth, dto);
    }

    // Remote albums go first, so that an error leaves no local album changed.
    const errors: (BulkIdErrorReason | undefined)[] = [];
    let added = false;
    const tally = ({ success, error }: { success: boolean; error?: BulkIdErrorReason }) => {
      added ||= success;
      if (!success) {
        errors.push(error);
      }
    };
    for (const ids of chunk(dto.assetIds, MAX_ASSETS_PER_ADD)) {
      const selection = await this.selectionOf(auth, ids);
      for (const { albumId, home } of remote) {
        for (const result of await this.addToHome(auth, albumId, home, ids, selection)) {
          tally(result);
        }
      }
    }
    const unrefused = local.filter((albumId) => !refusedByAlbum.has(albumId));
    if (unrefused.length > 0) {
      tally(await super.addAssetsToAlbums(auth, { albumIds: unrefused, assetIds: dto.assetIds }));
    }
    for (const [albumId, refused] of refusedByAlbum) {
      const assetIds = dto.assetIds.filter((id) => !refused.has(id));
      tally(
        assetIds.length > 0
          ? await super.addAssetsToAlbums(auth, { albumIds: [albumId], assetIds })
          : { success: false, error: BulkIdErrorReason.NO_PERMISSION },
      );
    }

    if (added) {
      return { success: true };
    }
    // `duplicate` only when every part already had the assets, as Immich's own answer means.
    const refusal = errors.find((error) => error !== BulkIdErrorReason.DUPLICATE);
    return { success: false, error: refusal ?? BulkIdErrorReason.DUPLICATE };
  }

  /** Immich's add, except for the photos of users of another instance who are not members of the album. */
  private async addAssetsToLocalAlbum(auth: AuthDto, id: string, dto: BulkIdsDto): Promise<BulkIdResponseDto[]> {
    const refusedByAlbum = await this.albumAssetRepository.getRemoteAssetIdsOfNonMembersByAlbum([id], dto.ids);
    const refused = refusedByAlbum.get(id) ?? new Set<string>();
    if (refused.size === 0) {
      return super.addAssets(auth, id, dto);
    }
    const added = await super.addAssets(auth, id, { ids: dto.ids.filter((assetId) => !refused.has(assetId)) });
    let next = 0;
    return dto.ids.map((assetId) =>
      refused.has(assetId) ? { id: assetId, success: false, error: BulkIdErrorReason.NO_PERMISSION } : added[next++],
    );
  }

  /** What one chunk of assets sends to a home: `assets[i]` is the origin of `localIds[i]`. */
  private async selectionOf(auth: AuthDto, ids: string[]): Promise<AddSelection> {
    const allowed = await this.checkAccess({ auth, permission: Permission.AssetShare, ids });
    const rows = await this.peerSyncRepository.asset.getByIds([...allowed]);
    const selection: AddSelection = { localIds: [], assets: [], lines: [], unsendable: new Set() };
    const send = (localId: string, origin: AssetOrigin, lines: AssetLine[] = []) => {
      selection.localIds.push(localId);
      selection.assets.push(origin);
      selection.lines.push(...lines);
    };
    for (const row of rows) {
      if (row.remoteId !== null && row.remoteInstance !== null) {
        send(row.id, { assetId: row.remoteId, assetInstance: row.remoteInstance });
      } else if (row.ownerId === auth.user.id) {
        const lines = assetLinesOf(row);
        if (lines.length > 0) {
          send(row.id, { assetId: row.id, assetInstance: thisInstanceName() }, lines);
        } else {
          selection.unsendable.add(row.id);
        }
      } else {
        send(row.id, { assetId: row.id, assetInstance: thisInstanceName() });
      }
    }
    return selection;
  }

  /** Adds one chunk to the home of an album, and to the copy only what the home accepted. */
  private async addToHome(
    auth: AuthDto,
    albumId: string,
    home: RemoteRef,
    ids: string[],
    { localIds, assets, lines, unsendable }: AddSelection,
  ): Promise<BulkIdResponseDto[]> {
    const accepted = new Set<string>();
    // So that the copy shows no photo the album's other members cannot see.
    const refused = new Map<string, BulkIdErrorReason>([...unsendable].map((id) => [id, BulkIdErrorReason.NOT_FOUND]));
    if (assets.length > 0) {
      const { results } = await this.albumWriteRouter.send(home, (peer) =>
        peer.addAlbumAssets(home.remoteId, { userId: auth.user.id, assets, lines }),
      );
      if (results.length !== assets.length) {
        throw new BadGatewayException("The album's instance answered for a different number of assets");
      }
      for (const [i, { success, error }] of results.entries()) {
        if (success) {
          accepted.add(localIds[i]);
        } else {
          refused.set(localIds[i], error ?? BulkIdErrorReason.UNKNOWN);
        }
      }
    }

    const results = await super.addAssets(auth, albumId, { ids: ids.filter((id) => !refused.has(id)) });
    const copied = new Map(results.map((result) => [result.id, result]));
    // The pull may have linked an accepted asset first, so Immich's `duplicate` is not passed on.
    return ids.map((id) => {
      const error = refused.get(id);
      if (error !== undefined) {
        return { id, success: false, error };
      }
      return accepted.has(id) ? { id, success: true } : copied.get(id)!;
    });
  }

  /** A selection goes in requests of a bounded size. A failure part-way keeps what was already removed. */
  override async removeAssets(auth: AuthDto, id: string, dto: BulkIdsDto): Promise<BulkIdResponseDto[]> {
    const home = await this.albumWriteRouter.homeOf(id);
    if (!home) {
      return super.removeAssets(auth, id, dto);
    }
    const results: BulkIdResponseDto[] = [];
    for (const ids of chunk(dto.ids, MAX_ASSETS_PER_WRITE)) {
      const origins = await this.remoteAssetRepository.originsOf(this.db, ids);
      const assets = ids.flatMap((assetId) => origins.get(assetId) ?? []);
      if (assets.length > 0) {
        await this.albumWriteRouter.send(home, (peer) =>
          peer.removeAlbumAssets(home.remoteId, { userId: auth.user.id, assets }),
        );
      }
      results.push(...(await super.removeAssets(auth, id, { ids })));
    }
    return results;
  }

  // The pull may change the copy's members before the home answers, so the copy is changed
  // with the repositories, which do nothing for a row that is gone or already there, not with `super`.
  // A selection goes in requests of a bounded size. A failure part-way keeps what was already added.
  override async addUsers(auth: AuthDto, id: string, dto: AddUsersDto): Promise<AlbumResponseDto> {
    await this.refuseIndirect(dto.albumUsers.map(({ userId }) => userId));
    const home = await this.albumWriteRouter.homeOf(id);
    if (!home) {
      await this.requireAccess({ auth, permission: Permission.AlbumShare, ids: [id] });
      await this.albumInviterRepository.record(
        id,
        auth.user.id,
        dto.albumUsers.map(({ userId }) => userId),
      );
      return super.addUsers(auth, id, dto);
    }
    if (dto.albumUsers.some(({ role }) => role === AlbumUserRole.Owner)) {
      throw new BadRequestException('Cannot add another owner');
    }
    const origins = await this.shadowUserRepository.originsOf(dto.albumUsers.map(({ userId }) => userId));
    for (const users of chunk(dto.albumUsers, MAX_MEMBERS_PER_ADD)) {
      await this.addMembersAtHomeAndCopy(auth, id, home, users, origins);
    }
    return this.get(auth, id);
  }

  override async removeUser(auth: AuthDto, id: string, userId: string | 'me'): Promise<void> {
    const home = await this.albumWriteRouter.homeOf(id);
    const memberId = userId === 'me' ? auth.user.id : userId;
    if (!home) {
      await super.removeUser(auth, id, userId);
      if (await this.shadowUserRepository.isShadow(memberId)) {
        await this.albumAssetRepository.removeAssetsOwnedBy(id, memberId);
        await this.albumRepository.updateThumbnails();
      }
      return;
    }
    const member = await this.shadowUserRepository.originOf(memberId);
    await this.albumWriteRouter.send(home, (peer) =>
      peer.removeAlbumMember(home.remoteId, { userId: auth.user.id, member }),
    );
    await this.albumUserRepository.delete({ albumId: id, userId: memberId });
  }

  override async updateUser(auth: AuthDto, id: string, userId: string, dto: UpdateAlbumUserDto): Promise<void> {
    const home = await this.albumWriteRouter.homeOf(id);
    if (!home) {
      return super.updateUser(auth, id, userId, dto);
    }
    const member = await this.shadowUserRepository.originOf(userId);
    await this.albumWriteRouter.send(home, (peer) =>
      peer.updateAlbumMember(home.remoteId, { userId: auth.user.id, member, role: dto.role }),
    );
    await this.albumUserRepository.update({ albumId: id, userId }, { role: dto.role });
  }

  /** Adds one chunk of users to the home of an album, and to the copy. Local users are told of it. */
  private async addMembersAtHomeAndCopy(
    auth: AuthDto,
    albumId: string,
    home: RemoteRef,
    users: AddUsersDto['albumUsers'],
    origins: Map<string, UserOrigin>,
  ): Promise<void> {
    const members = users.map(({ userId, role }) => ({ userId, role: role ?? AlbumUserRole.Editor }));
    await this.albumWriteRouter.send(home, (peer) =>
      peer.addAlbumMembers(home.remoteId, {
        userId: auth.user.id,
        members: members.map(({ userId, role }) => ({ ...origins.get(userId)!, role })),
      }),
    );
    const added = await this.remoteAlbumRepository.addNewMembers(this.db, albumId, members);
    for (const userId of added) {
      if (isThisInstance(origins.get(userId)!.instance)) {
        await this.eventRepository.emit('AlbumInvite', { id: albumId, userId, senderName: auth.user.name });
      }
    }
  }
}
