import { sql, type Expression, type SqlBool } from 'kysely';
import { REMOTE_SCHEME } from 'src/fedimmich/uri.js';

/** Excludes rows whose path is a `fedimmich://` URI. */
export const notRemote = (column: 'asset.originalPath' | 'asset_file.path'): Expression<SqlBool> =>
  sql<SqlBool>`${sql.ref(column)} not like ${`${REMOTE_SCHEME}%`}`;
