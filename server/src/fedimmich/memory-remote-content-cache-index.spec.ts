import { MemoryRemoteContentCacheIndex } from 'src/fedimmich/memory-remote-content-cache-index.js';
import { describeRemoteContentCacheIndex } from 'src/fedimmich/remote-content-cache-index.contract.js';

describeRemoteContentCacheIndex(MemoryRemoteContentCacheIndex.name, () => {
  let now = 1_000_000;
  return Promise.resolve({
    index: new MemoryRemoteContentCacheIndex(() => now),
    advance: (ms) => {
      now += ms;
      return Promise.resolve();
    },
  });
});
