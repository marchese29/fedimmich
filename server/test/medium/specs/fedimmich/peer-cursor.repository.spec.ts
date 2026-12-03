import { Kysely } from 'kysely';
import { PeerCursorRepository } from 'src/fedimmich/peer-cursor.repository.js';
import { toAck } from 'src/fedimmich/peer-sync-payload.js';
import { DB } from 'src/schema/index.js';
import { getKyselyDB } from 'test/utils.js';

const A = '019b7a2c-8000-7000-8000-000000000001';
const B = '019b7a2c-8000-7000-8000-000000000002';

let db: Kysely<DB>;

beforeAll(async () => {
  db = await getKyselyDB();
});

afterAll(async () => {
  await db.destroy();
});

describe(PeerCursorRepository.name, () => {
  it('reads back what it saved, per instance', async () => {
    const sut = new PeerCursorRepository(db);
    await sut.save('one.cursor.example', [toAck('user', A), toAck('assetBackfill', A, B)]);
    await sut.save('two.cursor.example', [toAck('complete', B)]);

    expect(await sut.getAll('one.cursor.example')).toEqual([toAck('assetBackfill', A, B), toAck('user', A)]);
    expect(await sut.getAll('two.cursor.example')).toEqual([toAck('complete', B)]);
    expect(await sut.getAll('three.cursor.example')).toEqual([]);
  });

  it('replaces the cursor of a type and keeps the others', async () => {
    const sut = new PeerCursorRepository(db);
    await sut.save('replace.cursor.example', [toAck('user', A), toAck('album', A)]);
    await sut.save('replace.cursor.example', [toAck('user', B)]);

    expect(await sut.getAll('replace.cursor.example')).toEqual([toAck('album', A), toAck('user', B)]);
  });

  it('keeps the last ack of a type within one save', async () => {
    const sut = new PeerCursorRepository(db);
    await sut.save('last.cursor.example', [toAck('link', A), toAck('link', B)]);

    expect(await sut.getAll('last.cursor.example')).toEqual([toAck('link', B)]);
  });

  it('deletes one instance only', async () => {
    const sut = new PeerCursorRepository(db);
    await sut.save('gone.cursor.example', [toAck('user', A)]);
    await sut.save('kept.cursor.example', [toAck('user', A)]);
    await sut.deleteAll('gone.cursor.example');

    expect(await sut.getAll('gone.cursor.example')).toEqual([]);
    expect(await sut.getAll('kept.cursor.example')).toEqual([toAck('user', A)]);
  });
});
