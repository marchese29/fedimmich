import { sql, type Expression, type SqlBool } from 'kysely';

/** Excludes users that have a `fedimmich_shadow_user` row. */
export const notShadow = (): Expression<SqlBool> =>
  sql<SqlBool>`not exists (select 1 from "fedimmich_shadow_user" where "fedimmich_shadow_user"."userId" = "user"."id")`;
