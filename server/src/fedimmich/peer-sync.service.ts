import { Injectable } from '@nestjs/common';
import { Writable } from 'node:stream';
import { AlbumUserRole } from 'src/enum.js';
import { thisInstanceName } from 'src/fedimmich/config.js';
import { PeerSyncBackfill } from 'src/fedimmich/peer-sync-base.js';
import {
  AssetRow,
  CursorType,
  PeerCursors,
  PeerSyncLine,
  ackTime,
  mapAlbum,
  mapAsset,
  mapUser,
  toAck,
} from 'src/fedimmich/peer-sync-payload.js';
import { PeerSyncWaker } from 'src/fedimmich/peer-sync-waker.js';
import { PeerSyncRepository } from 'src/fedimmich/peer-sync.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { ClientDisconnectedError, waitForDrain } from 'src/utils/response.js';
import { mapJsonLine } from 'src/utils/sync.js';

// Immich prunes audit rows after 31 days.
export const RESET_AFTER_MS = 30 * 24 * 60 * 60 * 1000;

type Owned = { ownerId: string; ownerInstance: string | null; ownerRemoteId: string | null; ownerName: string | null };

type CoMember = { id: string; instance: string | null; remoteId: string | null; name: string | null };

const owner = (row: Owned): CoMember => ({
  id: row.ownerId,
  instance: row.ownerInstance,
  remoteId: row.ownerRemoteId,
  name: row.ownerName,
});

type AssetSource = AssetRow & Owned & { livePhotoVideo?: (AssetRow & Owned) | null };

type BackfillType = 'assetBackfill' | 'memberBackfill' | 'linkBackfill';

type Stream = {
  peer: string;
  nowId: string;
  cursors: PeerCursors;
  response: Writable;
  /** Users already sent in this response. */
  users: Set<string>;
  written: boolean;
};

@Injectable()
export class PeerSyncService {
  constructor(
    private peerSyncRepository: PeerSyncRepository,
    private logger: LoggingRepository,
    private peerSyncWaker: PeerSyncWaker,
  ) {
    this.logger.setContext(PeerSyncService.name);
  }

  /** Holds a response that would carry no line until a change, or `holdMs`, then ends it with `complete`. */
  async stream(peer: string, cursors: PeerCursors, response: Writable): Promise<void> {
    const s: Stream = { peer, nowId: '', cursors, response, users: new Set(), written: false };

    try {
      await this.streamInternal(s);
    } catch (error) {
      if (error instanceof ClientDisconnectedError) {
        this.logger.debug(`${peer} closed the sync connection`);
        return;
      }
      if (!s.written) {
        throw error;
      }
      this.logger.error(`Sync stream to ${peer} failed`, error);
      response.destroy();
    }
  }

  private async streamInternal(s: Stream) {
    const deadline = Date.now() + this.peerSyncWaker.holdMs;

    for (;;) {
      // Taken before the queries, so a change committed during them is not missed.
      const mark = await this.peerSyncWaker.mark();
      s.nowId = await this.peerSyncRepository.getNowId();

      const complete = s.cursors.complete;
      const now = ackTime({ type: 'complete', updateId: s.nowId, extraId: '' });
      if (complete && now.getTime() - ackTime(complete).getTime() > RESET_AFTER_MS) {
        await this.write(s, { type: 'reset', data: {} });
        s.response.end();
        return;
      }

      await this.syncUsers(s);
      await this.syncAssets(s);
      await this.syncAlbums(s);
      await this.syncMembers(s);
      await this.syncLinks(s);

      if (s.written || Date.now() >= deadline) {
        break;
      }
      // Blocks until a notification after `mark`, or the deadline.
      const woken = await this.peerSyncWaker.waitForChange(mark, deadline, s.response);
      if (!woken) {
        break;
      }
    }

    await this.write(s, { type: 'complete', data: {}, ack: toAck('complete', s.nowId) });
    s.response.end();
  }

  private async syncUsers(s: Stream) {
    const { user } = this.peerSyncRepository;
    for await (const { id, userId } of user.getDeletes(this.range(s, 'userDelete'))) {
      await this.write(s, { type: 'userDelete', data: { userId }, ack: toAck('userDelete', id) });
    }
    for await (const row of user.getUpserts(s.peer, this.range(s, 'user'))) {
      s.users.add(row.id);
      await this.write(s, { type: 'user', data: mapUser(row), ack: toAck('user', row.updateId) });
    }
  }

  private async syncAssets(s: Stream) {
    const { asset } = this.peerSyncRepository;
    const assetCreate = s.cursors.assetCreate;

    for await (const { id, assetId } of asset.getDeletes(s.peer, this.range(s, 'assetDelete'))) {
      await this.write(s, { type: 'assetDelete', data: { assetId }, ack: toAck('assetDelete', id) });
    }

    await this.backfill(
      s,
      'assetBackfill',
      'assetCreate',
      (backfill) => asset.getBackfill(backfill),
      (row, ack) => this.writeAsset(s, row, ack),
    );

    if (assetCreate) {
      for await (const row of asset.getUpdates(s.peer, this.range(s, 'assetUpdate'), assetCreate.updateId)) {
        await this.writeAsset(s, row, toAck('assetUpdate', row.changeId));
      }
    }

    let first = true;
    for await (const row of asset.getCreates(s.peer, this.range(s, 'assetCreate'))) {
      if (first) {
        await this.writeAck(s, toAck('assetUpdate', s.nowId));
        first = false;
      }
      await this.writeAsset(s, row, toAck('assetCreate', row.updateId));
    }
  }

  private async syncAlbums(s: Stream) {
    const { album } = this.peerSyncRepository;
    for await (const { id, albumId } of album.getDeletes(s.peer, this.range(s, 'albumDelete'))) {
      await this.write(s, { type: 'albumDelete', data: { albumId }, ack: toAck('albumDelete', id) });
    }
    for await (const row of album.getUpserts(s.peer, this.range(s, 'album'))) {
      await this.write(s, { type: 'album', data: mapAlbum(row), ack: toAck('album', row.updateId) });
    }
  }

  private async syncMembers(s: Stream) {
    const { member } = this.peerSyncRepository;
    for await (const row of member.getDeletes(s.peer, this.range(s, 'memberDelete'))) {
      const data = {
        albumId: row.albumId,
        userId: row.remoteId ?? row.userId,
        instance: row.instance ?? thisInstanceName(),
      };
      await this.write(s, { type: 'memberDelete', data, ack: toAck('memberDelete', row.id) });
    }

    type MemberRow = {
      albumId: string;
      userId: string;
      role: AlbumUserRole;
      instance: string | null;
      remoteId: string | null;
      name: string;
      inviterId: string | null;
      inviterInstance: string | null;
      inviterRemoteId: string | null;
    };
    const writeMember = async (
      { albumId, userId, role, instance, remoteId, name, inviterId, inviterInstance, inviterRemoteId }: MemberRow,
      ack: string,
    ) => {
      await this.writeCoMember(s, { id: userId, instance, remoteId, name });
      const data = {
        albumId,
        userId: remoteId ?? userId,
        instance: instance ?? thisInstanceName(),
        role,
        inviterId: inviterId && (inviterRemoteId ?? inviterId),
        inviterInstance: inviterId && (inviterInstance ?? thisInstanceName()),
      };
      await this.write(s, { type: 'member', data, ack });
    };

    await this.backfill(
      s,
      'memberBackfill',
      'member',
      (backfill: PeerSyncBackfill) => member.getBackfill(backfill),
      writeMember,
    );
    for await (const row of member.getUpserts(s.peer, this.range(s, 'member'))) {
      await writeMember(row, toAck('member', row.updateId));
    }
  }

  private async syncLinks(s: Stream) {
    const { link } = this.peerSyncRepository;
    type LinkRow = { albumId: string; assetId: string; remoteId: string | null; instance: string | null };
    const toLink = ({ albumId, assetId, remoteId, instance }: LinkRow) => ({
      albumId,
      assetId: remoteId ?? assetId,
      assetInstance: instance ?? thisInstanceName(),
    });

    for await (const row of link.getDeletes(s.peer, this.range(s, 'linkDelete'))) {
      await this.write(s, { type: 'linkDelete', data: toLink(row), ack: toAck('linkDelete', row.id) });
    }

    const writeLink = (row: LinkRow, ack: string) => this.write(s, { type: 'link', data: toLink(row), ack });

    await this.backfill(
      s,
      'linkBackfill',
      'link',
      (backfill: PeerSyncBackfill) => link.getBackfill(backfill),
      writeLink,
    );
    for await (const row of link.getUpserts(s.peer, this.range(s, 'link'))) {
      await writeLink(row, toAck('link', row.updateId));
    }
  }

  /** Albums joined since the backfill checkpoint, sent whole up to the `upToType` cursor. */
  private async backfill<R extends { updateId: string }>(
    s: Stream,
    type: BackfillType,
    upToType: CursorType,
    rows: (backfill: PeerSyncBackfill) => AsyncIterable<R>,
    writeRow: (row: R, ack: string) => Promise<void>,
  ) {
    const checkpoint = s.cursors[type];
    const upTo = s.cursors[upToType];
    const albums = await this.peerSyncRepository.album.getJoined(s.peer, s.nowId, checkpoint?.updateId);

    if (!upTo) {
      const last = albums.at(-1)?.joinId;
      if (last && !(last === checkpoint?.updateId && checkpoint.extraId === 'complete')) {
        await this.writeAck(s, toAck(type, last, 'complete'));
      }
      return;
    }

    for (const { albumId, joinId } of albums) {
      const same = joinId === checkpoint?.updateId;
      if (same && checkpoint.extraId === 'complete') {
        continue;
      }
      const after = (same && checkpoint.extraId) || undefined;
      for await (const row of rows({ nowId: s.nowId, albumId, upTo: upTo.updateId, after })) {
        await writeRow(row, toAck(type, joinId, row.updateId));
      }
      await this.writeAck(s, toAck(type, joinId, 'complete'));
    }
  }

  private async writeAsset(s: Stream, row: AssetSource, ack: string) {
    const line = mapAsset(row);
    if (!line) {
      this.logger.debug(`Skipping asset ${row.id}: its original cannot be named`);
      return;
    }
    await this.writeCoMember(s, owner(row));

    const video = row.livePhotoVideo;
    if (video) {
      await this.writeCoMember(s, owner(video));
      const videoLine = mapAsset(video);
      if (videoLine) {
        await this.write(s, { type: 'asset', data: videoLine });
      }
    }

    await this.write(s, { type: 'asset', data: line, ack });
  }

  /** A third instance's user, whose `user` row may predate the cursor. */
  private async writeCoMember(s: Stream, { id, instance, remoteId, name }: CoMember) {
    if (instance === null || remoteId === null || instance === s.peer || s.users.has(id)) {
      return;
    }
    s.users.add(id);
    await this.write(s, { type: 'user', data: { id: remoteId, instance, name: name ?? '', deletedAt: null } });
  }

  private range(s: Stream, type: CursorType) {
    return { nowId: s.nowId, after: s.cursors[type]?.updateId };
  }

  private writeAck(s: Stream, ack: string) {
    return this.write(s, { type: 'ack', data: {}, ack });
  }

  private async write(s: Stream, line: PeerSyncLine) {
    const { response } = s;
    if (response.destroyed || response.writableEnded) {
      throw new ClientDisconnectedError();
    }
    s.written = true;
    if (!response.write(mapJsonLine(line))) {
      await waitForDrain(response);
    }
  }
}
