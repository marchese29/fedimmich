import { NotFoundException } from '@nestjs/common';
import express from 'express';
import { Kysely, sql } from 'kysely';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { Server, createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import request from 'supertest';
import { ImmichEnvironment } from 'src/enum.js';
import { DirectoryFetcher } from 'src/fedimmich/fake-peer.js';
import { PostgresRemoteContentCacheIndex } from 'src/fedimmich/postgres-remote-content-cache-index.js';
import { RemoteContentCache } from 'src/fedimmich/remote-content-cache.js';
import { Resolver } from 'src/fedimmich/resolver.js';
import { ShadowUserRepository } from 'src/fedimmich/shadow-user.repository.js';
import { ClusterGroupRepository } from 'src/repositories/cluster-group.repository.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { UserRepository } from 'src/repositories/user.repository.js';
import { DB } from 'src/schema/index.js';
import { UserService } from 'src/services/user.service.js';
import { sendFile } from 'src/utils/file.js';
import { newMediumService } from 'test/medium.factory.js';
import { automock, getKyselyDB } from 'test/utils.js';

const ID = '0a1b2c3d-4e5f-6789-abcd-ef0123456789';
const FIRST = new Date('2026-01-02T03:04:05.000Z');
const SECOND = new Date('2026-02-03T04:05:06.000Z');

describe('shadow user avatars', () => {
  let db: Kysely<DB>;
  let root: string;
  let server: Server;
  let sut: UserService;
  let shadowUsers: ShadowUserRepository;

  const cacheRows = async () => {
    const { rows } = await sql<{ n: string }>`SELECT count(*) AS n FROM fedimmich_remote_content_cache`.execute(db);
    return Number(rows[0].n);
  };

  // The cache evicts in the background after a download; destroying the pool under it can hang.
  const backgroundQueriesDone = async () => {
    for (let i = 0; i < 100; i++) {
      const { rows } = await sql<{ n: string }>`
        SELECT count(*) AS n FROM pg_stat_activity
        WHERE datname = current_database() AND pid <> pg_backend_pid() AND state <> 'idle'`.execute(db);
      if (Number(rows[0].n) === 0) {
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  };

  const getAvatar = () => request(server).get('/avatar').responseType('blob');

  beforeEach(async () => {
    process.env.IMMICH_ENV = ImmichEnvironment.Testing;
    db = await getKyselyDB();
    root = await mkdtemp(join(tmpdir(), 'fedimmich-avatar-'));
    for (const [changedAt, bytes] of [
      [FIRST, 'first'],
      [SECOND, 'second'],
    ] as const) {
      const file = join(root, 'peer', 'b.example', 'user', ID, `${changedAt.getTime()}.webp`);
      await mkdir(join(file, '..'), { recursive: true });
      await writeFile(file, bytes);
    }

    ({ sut } = newMediumService(UserService, {
      database: db,
      real: [ClusterGroupRepository, UserRepository],
      mock: [LoggingRepository],
    }));
    shadowUsers = new ShadowUserRepository(db);

    const logger = automock(LoggingRepository, { strict: false });
    const fetcher = new DirectoryFetcher(join(root, 'peer'));
    const resolver = new Resolver(
      new RemoteContentCache({
        dir: join(root, 'cache'),
        index: new PostgresRemoteContentCacheIndex(db),
        fetcher,
        maxBytes: 100 * 1024 * 1024,
        logger,
      }),
      fetcher,
    );
    const app = express();
    app.get('/avatar', (req, res, next) => {
      void sendFile(res, next, () => sut.getProfileImage(ID), logger, resolver);
    });
    app.use((error: Error, req: express.Request, res: express.Response, _next: express.NextFunction) => {
      res.status(error instanceof NotFoundException ? 404 : 500).end();
    });
    server = createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  });

  afterEach(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await rm(root, { recursive: true, force: true });
    await backgroundQueriesDone();
    await db.destroy();
  });

  const create = (avatar?: { changedAt: Date; extension: string }) =>
    shadowUsers.upsert({ instance: 'b.example', userId: ID, handle: 'bob@b.example', name: 'Bob', avatar });

  it("serves the fake peer's bytes with the avatar's type", async () => {
    await create({ changedAt: FIRST, extension: 'webp' });

    const response = await getAvatar();

    expect(response.status).toBe(200);
    expect(response.headers['content-type']).toBe('image/webp');
    expect(response.body.toString()).toBe('first');
  });

  it('caches a new avatar under a second row', async () => {
    await create({ changedAt: FIRST, extension: 'webp' });
    await getAvatar();
    expect(await cacheRows()).toBe(1);

    await create({ changedAt: SECOND, extension: 'webp' });
    const response = await getAvatar();

    expect(response.body.toString()).toBe('second');
    expect(await cacheRows()).toBe(2);
  });

  it('has no avatar to serve when none was given', async () => {
    await create();

    await expect(sut.getProfileImage(ID)).rejects.toBeInstanceOf(NotFoundException);
  });
});
