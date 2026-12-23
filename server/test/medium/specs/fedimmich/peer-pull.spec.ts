import { registerSchemas } from '@immich/nestjs-standard-schema';
import { INestApplication } from '@nestjs/common';
import { APP_FILTER, APP_GUARD, APP_PIPE } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { json } from 'body-parser';
import { Kysely, sql } from 'kysely';
import { ClsService } from 'nestjs-cls';
import { randomUUID } from 'node:crypto';
import { AddressInfo } from 'node:net';
import { Readable } from 'node:stream';
import postgres from 'postgres';
import { excludePaths } from 'src/constants.js';
import { ImmichWorker } from 'src/enum.js';
import { AlbumAssetRepository } from 'src/fedimmich/album-asset.repository.js';
import { createPeerSyncApplier } from 'src/fedimmich/create-peer-sync-applier.js';
import { DepartedInstanceSweep } from 'src/fedimmich/departed-instances.js';
import { keepFederationRawBody } from 'src/fedimmich/federation-api.js';
import { FederationController } from 'src/fedimmich/federation.controller.js';
import { FederationGuard } from 'src/fedimmich/federation.guard.js';
import { GrantGuard } from 'src/fedimmich/grant.guard.js';
import { GrantService } from 'src/fedimmich/grant.service.js';
import { InstanceKeyRepository } from 'src/fedimmich/instance-key.repository.js';
import { KeyDocumentController } from 'src/fedimmich/key-document.controller.js';
import { PeerActivityService } from 'src/fedimmich/peer-activity.service.js';
import { PeerAlbumHandlers } from 'src/fedimmich/peer-album-handlers.js';
import { PeerAssetFileService } from 'src/fedimmich/peer-asset-file.service.js';
import { PeerAssetHandlers } from 'src/fedimmich/peer-asset-handlers.js';
import { PeerAvatarService } from 'src/fedimmich/peer-avatar.service.js';
import { PeerClient } from 'src/fedimmich/peer-client.js';
import { PeerCursorRepository } from 'src/fedimmich/peer-cursor.repository.js';
import { NullPeerEffectRunner } from 'src/fedimmich/peer-effect-runner.js';
import { PeerKeyRepository } from 'src/fedimmich/peer-key.repository.js';
import { PEER_PULL_LOCK, PeerPullLock } from 'src/fedimmich/peer-pull-lock.js';
import { PeerPullService } from 'src/fedimmich/peer-pull.service.js';
import { PeerAck, parseAck, toAck } from 'src/fedimmich/peer-sync-payload.js';
import { PeerSyncWaker } from 'src/fedimmich/peer-sync-waker.js';
import { PeerSyncRepository } from 'src/fedimmich/peer-sync.repository.js';
import { PeerSyncService } from 'src/fedimmich/peer-sync.service.js';
import { PeerUserHandlers } from 'src/fedimmich/peer-user-handlers.js';
import { PeerWriteService } from 'src/fedimmich/peer-write.service.js';
import { RemoteAlbumRepository } from 'src/fedimmich/remote-album.repository.js';
import { RemoteAssetRepository } from 'src/fedimmich/remote-asset.repository.js';
import { ShadowUserRepository } from 'src/fedimmich/shadow-user.repository.js';
import { AuthGuard } from 'src/middleware/auth.guard.js';
import { GlobalExceptionFilter } from 'src/middleware/global-exception.filter.js';
import { GlobalValidationPipe } from 'src/middleware/global-validation.pipe.js';
import { AssetFileRepository } from 'src/repositories/asset-file.repository.js';
import { ConfigRepository } from 'src/repositories/config.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { AuthService } from 'src/services/auth.service.js';
import { BaseService } from 'src/services/base.service.js';
import { newMediumService } from 'test/medium.factory.js';
import { getKyselyDB, insertShadowUser } from 'test/utils.js';

const BATCH = 1000;

let db: Kysely<any>;
let url: string;
let peerCount = 0;
const openLocks: postgres.Sql[] = [];

beforeAll(async () => {
  db = await getKyselyDB();
  const { rows } = await sql<{ name: string }>`SELECT current_database() AS name`.execute(db);
  url = process.env.IMMICH_TEST_POSTGRES_URL!.replace(/\/mich$/, () => `/${rows[0].name}`);
});

afterAll(async () => {
  await db.destroy();
});

afterEach(async () => {
  await Promise.all(openLocks.splice(0).map((connection) => connection.end()));
});

const config = (worker = ImmichWorker.Microservices) =>
  ({
    getWorker: () => worker,
    getEnv: () => ({ database: { config: { connectionType: 'url', url } } }),
  }) as unknown as ConfigRepository;

const ackLine = (type: 'user' | 'complete' = 'user') => ({
  type: type === 'user' ? 'ack' : 'complete',
  data: {},
  ack: toAck(type, randomUUID()),
});

const newSweep = () => ({ run: vi.fn().mockResolvedValue(undefined) }) as unknown as DepartedInstanceSweep;

const peerName = () => `p${++peerCount}.pull.example`;

const lockedElsewhere = async (peer: string) => {
  const connection = postgres(url, { max: 1 });
  openLocks.push(connection);
  await connection`SELECT pg_advisory_lock(${PEER_PULL_LOCK}, hashtext(${peer}))`;
};

type Stream = (cursors: string[], signal?: AbortSignal) => AsyncIterable<unknown>;

const emit =
  (...lines: unknown[]): Stream =>
  () =>
    Readable.from(lines);

/** A pull service whose peer is the given stream, with the real lock and cursors. */
const newService = (stream: Stream) => {
  const logger = LoggingRepository.create();
  const cursors = new PeerCursorRepository(db);
  const users = new PeerUserHandlers(new ShadowUserRepository(db));
  const albums = new PeerAlbumHandlers(
    new RemoteAlbumRepository(),
    new RemoteAssetRepository(),
    new ShadowUserRepository(db),
    logger,
  );
  const assets = new PeerAssetHandlers(
    new RemoteAlbumRepository(),
    new RemoteAssetRepository(),
    new ShadowUserRepository(db),
    logger,
  );
  const requests: string[][] = [];
  const pull = vi.fn((cursors: string[], signal?: AbortSignal) => {
    requests.push(cursors);
    return stream(cursors, signal);
  });
  const client = { forInstance: () => ({ sync: pull }) } as unknown as PeerClient;
  const lock = new PeerPullLock(config());
  const sweep = newSweep();
  const service = new PeerPullService(
    config(),
    logger,
    client,
    cursors,
    createPeerSyncApplier(db, cursors, users, albums, assets, new NullPeerEffectRunner()),
    lock,
    sweep,
  );
  service.backoffBaseMs = 10;
  service.backoffMaxMs = 40;
  service.minGapMs = 10;
  service.lockedWaitMs = 50;
  return { service, lock, client, pull, cursors, logger, requests, sweep };
};

const idle = async function* (signal?: AbortSignal): AsyncGenerator<unknown> {
  await new Promise((_, reject) => {
    signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
  });
  yield;
};

const start = (service: PeerPullService, peer: string) => {
  vi.stubEnv('FEDIMMICH_TRUSTED_INSTANCES', peer);
  service.onApplicationBootstrap();
};

describe(PeerPullService.name, () => {
  beforeEach(() => {
    vi.unstubAllEnvs();
    vi.stubEnv('FEDIMMICH_INSTANCE_NAME', 'a.example');
  });

  describe('pullOnce', () => {
    it('sends the cursors the last pull saved', async () => {
      const peer = peerName();
      const complete = ackLine('complete');
      const { service, requests, lock } = newService(emit(complete));

      await expect(service.pullOnce(peer, new AbortController().signal)).resolves.toBe(true);
      await expect(service.pullOnce(peer, new AbortController().signal)).resolves.toBe(true);

      expect(requests).toEqual([[], [complete.ack]]);
      await lock.onModuleDestroy();
    });

    it('fails when the stream ends before complete', async () => {
      const { service, lock } = newService(emit(ackLine()));

      await expect(service.pullOnce(peerName(), new AbortController().signal)).rejects.toThrow(
        /before it was complete/,
      );
      await lock.onModuleDestroy();
    });

    it('does not pull while another connection holds the peer', async () => {
      const peer = peerName();
      await lockedElsewhere(peer);
      const { service, pull, lock } = newService(emit(ackLine('complete')));

      await expect(service.pullOnce(peer, new AbortController().signal)).resolves.toBe(false);

      expect(pull).not.toHaveBeenCalled();
      await lock.onModuleDestroy();
    });

    it('releases the lock when the pull ends', async () => {
      const peer = peerName();
      const { service, lock } = newService(emit(ackLine('complete')));
      await service.pullOnce(peer, new AbortController().signal);
      const other = postgres(url, { max: 1 });
      openLocks.push(other);

      const [row] = await other`SELECT pg_try_advisory_lock(${PEER_PULL_LOCK}, hashtext(${peer})) AS locked`;

      expect(row.locked).toBe(true);
      await lock.onModuleDestroy();
    });

    it('aborts when the lock connection is lost, and can pull again', async () => {
      const peer = peerName();
      let calls = 0;
      const { service, lock } = newService(async function* (_cursors, signal) {
        if (++calls === 1) {
          yield* idle(signal);
        }
        yield ackLine('complete');
      });
      const pulled = service.pullOnce(peer, new AbortController().signal);
      const assertion = expect(pulled).rejects.toThrow();
      await vi.waitFor(() => expect(calls).toBe(1), { timeout: 5000 });

      await sql`SELECT pg_terminate_backend(pid) FROM pg_locks WHERE locktype = 'advisory' AND classid = ${PEER_PULL_LOCK}`.execute(
        db,
      );
      await assertion;

      await expect(service.pullOnce(peer, new AbortController().signal)).resolves.toBe(true);
      await lock.onModuleDestroy();
    });
  });

  describe('loop', () => {
    it('does not start outside the microservices worker', async () => {
      const peer = peerName();
      const { client, pull, lock, logger, cursors } = newService(emit());
      const service = new PeerPullService(
        config(ImmichWorker.Api),
        logger,
        client,
        cursors,
        {} as any,
        lock,
        newSweep(),
      );

      start(service, peer);
      await service.onModuleDestroy();

      expect(pull).not.toHaveBeenCalled();
      await lock.onModuleDestroy();
    });

    it('does not start without an instance name', async () => {
      vi.stubEnv('FEDIMMICH_INSTANCE_NAME', undefined);
      const { service, pull, lock } = newService(emit());

      start(service, peerName());
      await service.onModuleDestroy();

      expect(pull).not.toHaveBeenCalled();
      await lock.onModuleDestroy();
    });

    it('sweeps before the loops start, and holds the lock of every trusted instance meanwhile', async () => {
      const peer = peerName();
      let duringSweep: boolean | undefined;
      const { service, pull, lock, sweep } = newService(emit(ackLine('complete')));
      const other = new PeerPullLock(config());
      sweep.run = vi.fn(async () => {
        duringSweep = await other.tryAcquire(peer);
        expect(pull).not.toHaveBeenCalled();
      });

      start(service, peer);
      await vi.waitFor(() => expect(pull).toHaveBeenCalled());

      expect(sweep.run).toHaveBeenCalledWith([peer]);
      expect(duringSweep).toBe(false);
      await service.onModuleDestroy();
      await lock.onModuleDestroy();
      await other.onModuleDestroy();
    });

    it('waits for another process that holds a lock, then sweeps and pulls', async () => {
      const peer = peerName();
      const { service, pull, lock, sweep } = newService(emit(ackLine('complete')));
      await lockedElsewhere(peer);

      start(service, peer);
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(sweep.run).not.toHaveBeenCalled();
      expect(pull).not.toHaveBeenCalled();

      await Promise.all(openLocks.splice(0).map((connection) => connection.end()));
      await vi.waitFor(() => expect(pull).toHaveBeenCalled());

      expect(sweep.run).toHaveBeenCalledTimes(1);
      await service.onModuleDestroy();
      await lock.onModuleDestroy();
    });

    it('ends the wait on shutdown, without a sweep or a pull', async () => {
      const peer = peerName();
      const { service, pull, lock, sweep } = newService(emit(ackLine('complete')));
      await lockedElsewhere(peer);

      start(service, peer);
      await new Promise((resolve) => setTimeout(resolve, 100));
      await service.onModuleDestroy();

      expect(sweep.run).not.toHaveBeenCalled();
      expect(pull).not.toHaveBeenCalled();
      await lock.onModuleDestroy();
    });

    it('starts the loops when the sweep fails', async () => {
      const peer = peerName();
      const { service, pull, lock, sweep, logger } = newService(emit(ackLine('complete')));
      sweep.run = vi.fn().mockRejectedValue(new Error('boom'));
      const warn = vi.spyOn(logger, 'warn');

      start(service, peer);
      await vi.waitFor(() => expect(pull).toHaveBeenCalled());

      expect(warn).toHaveBeenCalledWith(expect.stringContaining('boom'));
      await service.onModuleDestroy();
      await lock.onModuleDestroy();
    });

    it('backs off after a failure and resumes from the last committed batch', async () => {
      const peer = peerName();
      let calls = 0;
      const batch = Array.from({ length: BATCH }, () => ackLine());
      const { service, requests, lock, logger } = newService(async function* () {
        if (++calls === 1) {
          yield* batch;
          throw new Error('connection reset');
        }
        yield ackLine('complete');
        await new Promise(() => {});
      });
      const warn = vi.spyOn(logger, 'warn');
      const log = vi.spyOn(logger, 'log');

      start(service, peer);
      await vi.waitFor(() => expect(requests.length).toBeGreaterThanOrEqual(2), { timeout: 5000 });
      await service.onModuleDestroy();

      expect(requests[0]).toEqual([]);
      expect(requests[1]).toEqual([batch.at(-1)!.ack]);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('connection reset'));
      await vi.waitFor(() => expect(log).toHaveBeenCalledWith(expect.stringContaining('works again')), {
        timeout: 5000,
      });
      await lock.onModuleDestroy();
    });

    it('warns once for a failure that repeats', async () => {
      const peer = peerName();
      const { service, pull, lock, logger } = newService(() => {
        throw new Error('unreachable');
      });
      const warn = vi.spyOn(logger, 'warn');
      const debug = vi.spyOn(logger, 'debug');

      start(service, peer);
      await vi.waitFor(() => expect(pull.mock.calls.length).toBeGreaterThanOrEqual(4), {
        timeout: 5000,
      });
      await service.onModuleDestroy();

      expect(warn).toHaveBeenCalledTimes(1);
      expect(debug).toHaveBeenCalledWith(expect.stringContaining('failed again'));
      await lock.onModuleDestroy();
    });

    it('waits while another process holds the peer, then pulls', async () => {
      const peer = peerName();
      await lockedElsewhere(peer);
      const { service, pull, lock } = newService(async function* () {
        yield ackLine('complete');
        await new Promise(() => {});
      });

      start(service, peer);
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(pull).not.toHaveBeenCalled();

      await Promise.all(openLocks.splice(0).map((connection) => connection.end()));
      await vi.waitFor(() => expect(pull).toHaveBeenCalled(), { timeout: 5000 });
      await service.onModuleDestroy();
      await lock.onModuleDestroy();
    });

    it('stops a pull that is waiting', async () => {
      const peer = peerName();
      let waiting = false;
      const { service, lock } = newService(async function* (_cursors, signal) {
        waiting = true;
        yield* idle(signal);
      });

      start(service, peer);
      await vi.waitFor(() => expect(waiting).toBe(true), { timeout: 5000 });
      await service.onModuleDestroy();

      await lock.onModuleDestroy();
    });
  });

  describe('against the real route', () => {
    let app: INestApplication;
    let name: string;
    let waker: PeerSyncWaker;
    let client: PeerClient;
    const received: unknown[] = [];

    beforeAll(async () => {
      const instanceKeys = new InstanceKeyRepository(db);
      waker = new PeerSyncWaker(config(), LoggingRepository.create());
      waker.holdMs = 400;
      waker.settleMs = 50;
      const controllers = [FederationController, KeyDocumentController];
      registerSchemas({ controllers });
      const moduleRef = await Test.createTestingModule({
        controllers,
        providers: [
          { provide: APP_FILTER, useClass: GlobalExceptionFilter },
          { provide: APP_GUARD, useClass: AuthGuard },
          { provide: APP_PIPE, useClass: GlobalValidationPipe },
          { provide: LoggingRepository, useValue: LoggingRepository.create() },
          { provide: ClsService, useValue: { getId: vi.fn() } },
          { provide: AuthService, useValue: { authenticate: vi.fn(), requireSetupAvailable: vi.fn() } },
          { provide: InstanceKeyRepository, useValue: instanceKeys },
          { provide: PeerKeyRepository, useValue: new PeerKeyRepository(db) },
          { provide: PeerSyncRepository, useValue: new PeerSyncRepository(db) },
          { provide: PeerSyncWaker, useValue: waker },
          {
            provide: PeerAssetFileService,
            useValue: new PeerAssetFileService(
              db,
              new RemoteAlbumRepository(),
              new AlbumAssetRepository(db),
              new AssetFileRepository(db),
              LoggingRepository.create(),
            ),
          },
          { provide: PeerAvatarService, useValue: { getAvatar: vi.fn() } },
          { provide: PeerWriteService, useValue: {} },
          { provide: PeerActivityService, useValue: {} },
          PeerSyncService,
          GrantService,
          FederationGuard,
          GrantGuard,
          PeerClient,
        ],
      }).compile();
      app = moduleRef.createNestApplication({
        routeConflictPolicy: { duplicate: 'error' },
        routeResolutionStrategy: 'specificity',
      });
      app.use(json({ limit: '10mb', verify: keepFederationRawBody }));
      app.setGlobalPrefix('api', { exclude: excludePaths });
      await app.listen(0, '127.0.0.1');
      name = `127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
      client = app.get(PeerClient);
    });

    afterAll(async () => {
      await app.close();
      await waker.onModuleDestroy();
    });

    beforeEach(() => {
      received.length = 0;
      vi.stubEnv('FEDIMMICH_INSTANCE_NAME', name);
      vi.stubEnv('FEDIMMICH_TRUSTED_INSTANCES', name);
      vi.stubEnv('FEDIMMICH_ALLOW_HTTP', 'true');
    });

    const newRealService = () => {
      const cursors = new PeerCursorRepository(db);
      const applier = {
        apply: async (peer: string, lines: AsyncIterable<unknown>) => {
          const acks = new Map<string, PeerAck>();
          for await (const line of lines) {
            received.push(line);
            const ack = (line as { ack?: string }).ack;
            if (ack) {
              acks.set(ack.split('|', 1)[0], parseAck(ack));
            }
          }
          await cursors.save(db, peer, acks.values().toArray());
          return true;
        },
      };
      const lock = new PeerPullLock(config());
      const service = new PeerPullService(
        config(),
        LoggingRepository.create(),
        client,
        cursors,
        applier as any,
        lock,
        newSweep(),
      );
      return { service, lock };
    };

    it('ends with a bare complete when nothing changes', async () => {
      const { service, lock } = newRealService();
      await service.pullOnce(name, new AbortController().signal);
      received.length = 0;

      const started = Date.now();
      await expect(service.pullOnce(name, new AbortController().signal)).resolves.toBe(true);

      expect(received).toEqual([{ type: 'complete', data: {}, ack: expect.any(String) }]);
      expect(Date.now() - started).toBeGreaterThanOrEqual(waker.holdMs - 50);
      await lock.onModuleDestroy();
    });

    it('returns early when a write wakes the held response', async () => {
      const { service, lock } = newRealService();
      const { ctx } = newMediumService(BaseService, { database: db, real: [], mock: [LoggingRepository] });
      const { user: owner } = await ctx.newUser();
      const { album } = await ctx.newAlbum({ ownerId: owner.id });
      const member = await insertShadowUser(db, { instance: name, name: randomUUID() });
      await ctx.newAlbumUser({ albumId: album.id, userId: member });
      await service.pullOnce(name, new AbortController().signal);
      received.length = 0;

      const spy = vi.spyOn(waker, 'waitForChange');
      const started = Date.now();
      const pulled = service.pullOnce(name, new AbortController().signal);
      await vi.waitFor(() => expect(spy).toHaveBeenCalled(), { timeout: 5000 });
      const { asset } = await ctx.newAsset({ ownerId: owner.id });
      await ctx.newAlbumAsset({ albumId: album.id, assetId: asset.id });
      await pulled;

      expect(received.some((line) => (line as { type: string }).type === 'link')).toBe(true);
      expect(Date.now() - started).toBeLessThan(waker.holdMs);
      await lock.onModuleDestroy();
    });
  });
});
