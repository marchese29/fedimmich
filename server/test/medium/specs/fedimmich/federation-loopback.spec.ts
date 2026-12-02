import { INestApplication } from '@nestjs/common';
import { APP_FILTER, APP_GUARD } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { json } from 'body-parser';
import { Kysely, sql } from 'kysely';
import { ClsService } from 'nestjs-cls';
import { AddressInfo } from 'node:net';
import { excludePaths } from 'src/constants.js';
import { keepFederationRawBody } from 'src/fedimmich/federation-api.js';
import { FederationController } from 'src/fedimmich/federation.controller.js';
import { FederationGuard } from 'src/fedimmich/federation.guard.js';
import { InstanceKeyRepository } from 'src/fedimmich/instance-key.repository.js';
import { KeyDocumentController } from 'src/fedimmich/key-document.controller.js';
import { InstanceNotTrustedError, PeerClient } from 'src/fedimmich/peer-client.js';
import { PeerKeyRepository } from 'src/fedimmich/peer-key.repository.js';
import { signRequest } from 'src/fedimmich/signature.js';
import { AuthGuard } from 'src/middleware/auth.guard.js';
import { GlobalExceptionFilter } from 'src/middleware/global-exception.filter.js';
import { LoggingRepository } from 'src/repositories/logging.repository.js';
import { AuthService } from 'src/services/auth.service.js';
import { getKyselyDB } from 'test/utils.js';

describe('federation loopback', () => {
  let db: Kysely<any>;
  let app: INestApplication;
  let name: string;
  let client: PeerClient;

  beforeAll(async () => {
    db = await getKyselyDB();
    const instanceKeys = new InstanceKeyRepository(db);
    const moduleRef = await Test.createTestingModule({
      controllers: [FederationController, KeyDocumentController],
      providers: [
        { provide: APP_FILTER, useClass: GlobalExceptionFilter },
        { provide: APP_GUARD, useClass: AuthGuard },
        { provide: LoggingRepository, useValue: LoggingRepository.create() },
        { provide: ClsService, useValue: { getId: vi.fn() } },
        { provide: AuthService, useValue: { authenticate: vi.fn(), requireSetupAvailable: vi.fn() } },
        { provide: InstanceKeyRepository, useValue: instanceKeys },
        { provide: PeerKeyRepository, useValue: new PeerKeyRepository(db) },
        FederationGuard,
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
    await db.destroy();
  });

  beforeEach(() => {
    vi.unstubAllEnvs();
    vi.stubEnv('FEDIMMICH_INSTANCE_NAME', name);
    vi.stubEnv('FEDIMMICH_TRUSTED_INSTANCES', name);
    vi.stubEnv('FEDIMMICH_ALLOW_HTTP', 'true');
  });

  it('says hello to itself and stores its own key as a peer key', async () => {
    await expect(client.call(name, { method: 'GET', path: '/hello' })).resolves.toEqual({ name, peer: name });

    const { rows } = await sql<{ instance: string }>`SELECT instance FROM "fedimmich_peer_key"`.execute(db);
    expect(rows).toEqual([{ instance: name }]);
  });

  it('echoes a POST body', async () => {
    const body = { greeting: 'hi', list: [1, 2] };

    await expect(client.call(name, { method: 'POST', path: '/hello', body })).resolves.toEqual({
      name,
      peer: name,
      echo: body,
    });
  });

  it('is refused once the instance is off its own list', async () => {
    vi.stubEnv('FEDIMMICH_TRUSTED_INSTANCES', '');

    await expect(client.call(name, { method: 'GET', path: '/hello' })).rejects.toThrow(InstanceNotTrustedError);

    const url = `http://${name}/api/federation/v1/hello`;
    const { privateKey } = await app.get(InstanceKeyRepository).getOrCreate();
    const response = await fetch(url, { headers: await signRequest({ method: 'GET', url }, { name, privateKey }) });
    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({ code: 'not_listed' });
  });
});
