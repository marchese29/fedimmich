import { RawBuilder, sql } from 'kysely';

/** True when any of the row's columns differs from `values`, so an unchanged row is not rewritten. */
export const differs = (table: string, values: Record<string, unknown>): RawBuilder<boolean> => {
  const columns = Object.keys(values).map((column) => sql.ref(`${table}.${column}`));
  const given = Object.values(values).map((value) => sql`${value}`);
  return sql<boolean>`(${sql.join(columns)}) IS DISTINCT FROM (${sql.join(given)})`;
};
