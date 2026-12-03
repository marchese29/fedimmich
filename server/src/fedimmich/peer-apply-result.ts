import { Trx } from 'src/fedimmich/peer-apply.repository.js';
import { InboundLine } from 'src/fedimmich/peer-sync-line.js';

export type SkipReason =
  | 'invalid_line'
  | 'rejected_by_database'
  | 'own_instance'
  | 'user_id_taken'
  | 'not_ours'
  | 'album_not_homed_here'
  | 'user_missing'
  | 'owner_not_from_home'
  | 'owner_missing'
  | 'wrong_origin'
  | 'asset_id_taken'
  | 'duplicate_checksum'
  | 'not_vouched'
  | 'asset_missing';

export type Skip = { reason: SkipReason; quiet: boolean };

export type Result = 'applied' | 'unchanged' | Skip;

export type Batch = { trx: Trx; peer: string; thisInstance: string; trusted: string[] };

export type Data<T extends InboundLine['type']> = Extract<InboundLine, { type: T }>['data'];

export const skip = (reason: SkipReason, quiet = false): Skip => ({ reason, quiet });

export const written = (changed: boolean): Result => (changed ? 'applied' : 'unchanged');
