import { RemotePathError, assertLocal } from 'src/fedimmich/guard.js';

describe('assertLocal', () => {
  it('accepts a local path', () => {
    expect(() => assertLocal('/data/upload/a.jpg', 'stat')).not.toThrow();
  });

  it('throws RemotePathError for a remote path', () => {
    expect(() => assertLocal('fedimmich://peer.example/x/a.jpg', 'stat')).toThrow(RemotePathError);
  });

  it('uses a code that is not EXDEV', () => {
    try {
      assertLocal('fedimmich://peer.example/x/a.jpg', 'rename');
    } catch (error) {
      expect((error as RemotePathError).code).toBe('EFEDIMMICHREMOTE');
      expect((error as Error).message).toContain('rename');
    }
    expect.assertions(2);
  });
});
