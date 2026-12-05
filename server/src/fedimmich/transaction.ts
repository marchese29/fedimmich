import { Kysely } from 'kysely';
import { DB } from 'src/schema/index.js';

/** The caller's transaction, with the fork's tables. `what` names the row for the error outside one. */
export const inTransaction = <T extends Record<string, Record<string, any>> = Record<never, never>>(
  trx: Kysely<DB>,
  what: string,
): Kysely<DB & T> => {
  if (!trx.isTransaction) {
    throw new Error(`${what} is written inside a transaction`);
  }
  return trx.withTables<T>();
};
