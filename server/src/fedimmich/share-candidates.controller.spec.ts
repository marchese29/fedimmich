import request from 'supertest';
import { ShareCandidatesController } from 'src/fedimmich/share-candidates.controller.js';
import { ShareCandidatesService } from 'src/fedimmich/share-candidates.service.js';
import { factory } from 'test/small.factory.js';
import { ControllerContext, controllerSetup, mockBaseService } from 'test/utils.js';

describe(ShareCandidatesController.name, () => {
  let ctx: ControllerContext;
  const service = mockBaseService(ShareCandidatesService);

  beforeAll(async () => {
    ctx = await controllerSetup(ShareCandidatesController, [{ provide: ShareCandidatesService, useValue: service }]);
    return () => ctx.close();
  });

  beforeEach(() => {
    service.resetAllMocks();
    ctx.reset();
  });

  describe('GET /albums/:id/share-candidates', () => {
    it('should be an authenticated route', async () => {
      await request(ctx.getHttpServer()).get(`/albums/${factory.uuid()}/share-candidates`);
      expect(ctx.authenticate).toHaveBeenCalled();
    });

    it('should reject an invalid id', async () => {
      const { status, body } = await request(ctx.getHttpServer()).get('/albums/invalid/share-candidates');
      expect(status).toEqual(400);
      expect(body).toEqual(factory.responses.validationError([{ path: ['id'], message: 'Invalid UUID' }]));
    });
  });
});
