import { isDeepStrictEqual } from 'node:util';

/** True when any field of `next` differs from `current`. Dates, buffers and JSON compare by value. */
export const isChanged = <T extends object>(current: T, next: T): boolean =>
  (Object.keys(next) as (keyof T)[]).some((key) => !isDeepStrictEqual(current[key], next[key]));
