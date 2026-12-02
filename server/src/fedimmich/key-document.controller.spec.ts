import { createPublicKey, generateKeyPairSync } from 'node:crypto';
import request from 'supertest';
import { InstanceKeyRepository } from 'src/fedimmich/instance-key.repository.js';
import { KeyDocumentController } from 'src/fedimmich/key-document.controller.js';
import { ControllerContext, controllerSetup } from 'test/utils.js';

describe(KeyDocumentController.name, () => {
  let ctx: ControllerContext;
  const key = generateKeyPairSync('ed25519');
  const repository = { getOrCreate: vi.fn() };

  beforeAll(async () => {
    ctx = await controllerSetup(KeyDocumentController, [{ provide: InstanceKeyRepository, useValue: repository }]);
    return () => ctx.close();
  });

  beforeEach(() => {
    repository.getOrCreate.mockReset().mockResolvedValue(key);
    ctx.reset();
    vi.unstubAllEnvs();
  });

  describe('GET /.well-known/fedimmich', () => {
    it('serves the name, public key and API version', async () => {
      vi.stubEnv('FEDIMMICH_INSTANCE_NAME', 'a.example');

      const { status, body } = await request(ctx.getHttpServer()).get('/.well-known/fedimmich');

      expect(status).toBe(200);
      expect(body).toEqual({
        name: 'a.example',
        publicKey: { kty: 'OKP', crv: 'Ed25519', x: expect.any(String) },
        apiVersion: 1,
      });
      expect(createPublicKey({ key: body.publicKey, format: 'jwk' }).equals(key.publicKey)).toBe(true);
      expect(ctx.authenticate).not.toHaveBeenCalled();
    });

    it('is not found when the instance has no name', async () => {
      const { status } = await request(ctx.getHttpServer()).get('/.well-known/fedimmich');

      expect(status).toBe(404);
      expect(repository.getOrCreate).not.toHaveBeenCalled();
    });
  });
});
