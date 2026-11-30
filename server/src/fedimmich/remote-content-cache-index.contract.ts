import { beforeEach, describe, expect, it } from 'vitest';
import type { RemoteContentCacheIndex } from 'src/fedimmich/remote-content-cache-index.js';

export type RemoteContentCacheIndexHarness = {
  index: RemoteContentCacheIndex;
  /** Makes every row `ms` older. */
  advance(ms: number): Promise<void>;
};

const A = 'fedimmich://example.com/asset/1';
const B = 'fedimmich://example.com/asset/2';
const C = 'fedimmich://example.com/asset/3';
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const TIMEOUT = 60_000;

/** Behaviour every Remote Content Cache index must have. Run by each implementation's spec. */
export const describeRemoteContentCacheIndex = (
  name: string,
  create: () => Promise<RemoteContentCacheIndexHarness>,
) => {
  describe(`${name} (index contract)`, () => {
    let index: RemoteContentCacheIndex;
    let advance: (ms: number) => Promise<void>;

    beforeEach(async () => {
      ({ index, advance } = await create());
    });

    // Three `ready` rows, oldest first, 10 bytes each.
    const readyRows = async () => {
      for (const [n, uri] of [A, B, C].entries()) {
        await index.claim(id(n + 1), uri);
        await index.markReady(uri, id(n + 1), 10);
        await advance(1000);
      }
    };

    describe('claim and find', () => {
      it('finds nothing for an unknown URI', async () => {
        await expect(index.find(A)).resolves.toBeUndefined();
      });

      it('inserts a downloading row', async () => {
        await expect(index.claim(id(1), A)).resolves.toBe(true);

        await expect(index.find(A)).resolves.toMatchObject({ id: id(1), uri: A, state: 'downloading', size: null });
      });

      it('refuses a second claim and keeps the first', async () => {
        await index.claim(id(1), A);

        await expect(index.claim(id(2), A)).resolves.toBe(false);
        await expect(index.find(A)).resolves.toMatchObject({ id: id(1) });
      });

      it('reports the age since the download started', async () => {
        await index.claim(id(1), A);
        await advance(5000);

        const row = await index.find(A);

        expect(row?.ageMs).toBeGreaterThanOrEqual(5000);
        expect(row?.ageMs).toBeLessThan(10_000);
      });
    });

    describe('markReady', () => {
      it('marks a downloading row ready with its size', async () => {
        await index.claim(id(1), A);

        await expect(index.markReady(A, id(1), 123)).resolves.toBe(true);

        await expect(index.find(A)).resolves.toMatchObject({ state: 'ready', size: 123 });
      });

      it('sets the finisher id', async () => {
        await index.claim(id(1), A);

        await index.markReady(A, id(2), 5);

        await expect(index.find(A)).resolves.toMatchObject({ id: id(2) });
      });

      it('refuses a row that is already ready', async () => {
        await index.claim(id(1), A);
        await index.markReady(A, id(1), 5);

        await expect(index.markReady(A, id(2), 9)).resolves.toBe(false);
        await expect(index.find(A)).resolves.toMatchObject({ id: id(1), size: 5 });
      });

      it('refuses an unknown URI', async () => {
        await expect(index.markReady(A, id(1), 5)).resolves.toBe(false);
      });
    });

    describe('takeOver', () => {
      beforeEach(async () => {
        await index.claim(id(1), A);
      });

      it('is refused before the timeout', async () => {
        await advance(TIMEOUT - 1000);

        await expect(index.takeOver(A, id(1), id(2), TIMEOUT)).resolves.toBe(false);
        await expect(index.find(A)).resolves.toMatchObject({ id: id(1) });
      });

      it('is refused for an id that is no longer the row’s', async () => {
        await advance(TIMEOUT + 1000);

        await expect(index.takeOver(A, id(9), id(2), TIMEOUT)).resolves.toBe(false);
      });

      it('replaces the id and restarts the age after the timeout', async () => {
        await advance(TIMEOUT + 1000);

        await expect(index.takeOver(A, id(1), id(2), TIMEOUT)).resolves.toBe(true);

        const row = await index.find(A);
        expect(row?.id).toBe(id(2));
        expect(row?.ageMs).toBeLessThan(1000);
      });

      it('lets one taker through per timeout', async () => {
        await advance(TIMEOUT + 1000);

        await index.takeOver(A, id(1), id(2), TIMEOUT);

        await expect(index.takeOver(A, id(1), id(3), TIMEOUT)).resolves.toBe(false);
        await expect(index.takeOver(A, id(2), id(3), TIMEOUT)).resolves.toBe(false);
      });

      it('is refused for a ready row', async () => {
        await index.markReady(A, id(1), 5);
        await advance(TIMEOUT + 1000);

        await expect(index.takeOver(A, id(1), id(2), TIMEOUT)).resolves.toBe(false);
      });
    });

    describe('remove and removeByUri', () => {
      it('removes a row by id', async () => {
        await index.claim(id(1), A);

        await expect(index.remove(id(1))).resolves.toBe(true);

        await expect(index.find(A)).resolves.toBeUndefined();
        await expect(index.remove(id(1))).resolves.toBe(false);
      });

      it('ignores an id the row no longer has', async () => {
        await index.claim(id(1), A);
        await index.markReady(A, id(2), 5);

        await expect(index.remove(id(1))).resolves.toBe(false);
        await expect(index.find(A)).resolves.toMatchObject({ id: id(2) });
      });

      it('removes by URI whatever the state and returns the row', async () => {
        await index.claim(id(1), A);
        await index.claim(id(2), B);
        await index.markReady(B, id(2), 7);

        await expect(index.removeByUri(A)).resolves.toMatchObject({ id: id(1), state: 'downloading' });
        await expect(index.removeByUri(B)).resolves.toMatchObject({ id: id(2), state: 'ready', size: 7 });

        await expect(index.find(A)).resolves.toBeUndefined();
        await expect(index.find(B)).resolves.toBeUndefined();
      });

      it('returns nothing for an unknown URI', async () => {
        await expect(index.removeByUri(A)).resolves.toBeUndefined();
      });
    });

    describe('evictOldest', () => {
      it('evicts nothing when within the cap', async () => {
        await readyRows();

        await expect(index.evictOldest(30)).resolves.toEqual([]);
      });

      it('evicts the oldest rows until the excess is covered', async () => {
        await readyRows();

        const evicted = await index.evictOldest(15);

        expect(evicted.map((row) => row.uri)).toEqual([A, B]);
        await expect(index.find(A)).resolves.toBeUndefined();
        await expect(index.find(B)).resolves.toBeUndefined();
        await expect(index.find(C)).resolves.toMatchObject({ state: 'ready' });
      });

      it('evicts everything for a cap of zero', async () => {
        await readyRows();

        const evicted = await index.evictOldest(0);

        expect(evicted).toHaveLength(3);
      });

      it('never touches downloading rows', async () => {
        await index.claim(id(1), A);
        await advance(1000);
        await index.claim(id(2), B);
        await index.markReady(B, id(2), 10);

        const evicted = await index.evictOldest(0);

        expect(evicted.map((row) => row.uri)).toEqual([B]);
        await expect(index.find(A)).resolves.toMatchObject({ state: 'downloading' });
      });
    });
  });
};
