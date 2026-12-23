import { createZodDto } from '@immich/nestjs-standard-schema/zod';
import z from 'zod';
import { BulkIdErrorReason } from 'src/dtos/asset-ids.response.dto.js';
import { AlbumUserRole, AssetOrder } from 'src/enum.js';
import { LINE_DATA_SCHEMAS } from 'src/fedimmich/peer-sync-line.schema.js';
import type { AssetOrigin } from 'src/fedimmich/remote-asset.repository.js';
import { isValidPeer } from 'src/fedimmich/uri.js';

/** How many assets one request may name, so that no request grows with the size of a selection. */
export const MAX_ASSETS_PER_WRITE = 1000;

const InstanceSchema = z.string().refine(isValidPeer, 'Not an instance name');

/** `userId` is the acting user's ID on the calling instance. */
export const AlbumWriteSchema = z
  .object({
    userId: z.uuid(),
    name: z.string().optional(),
    description: z.string().nullable().optional(),
    order: z.enum(AssetOrder).optional(),
    isActivityEnabled: z.boolean().optional(),
    thumbnailAssetId: z.uuid().optional(),
    thumbnailAssetInstance: InstanceSchema.optional(),
  })
  .refine(
    (write) => (write.thumbnailAssetId === undefined) === (write.thumbnailAssetInstance === undefined),
    'A thumbnail asset and its instance come together',
  );

export type AlbumWrite = z.infer<typeof AlbumWriteSchema>;

export class AlbumWriteDto extends createZodDto(AlbumWriteSchema) {}

/** An asset or a member is named by its owner's instance and its ID there. */
export const AssetOriginSchema = z.object({
  assetId: z.uuid(),
  assetInstance: InstanceSchema,
}) satisfies z.ZodType<AssetOrigin>;

export const AlbumAssetsRemoveSchema = z.object({
  userId: z.uuid(),
  assets: z.array(AssetOriginSchema).min(1).max(MAX_ASSETS_PER_WRITE),
});

export type AlbumAssetsRemove = z.infer<typeof AlbumAssetsRemoveSchema>;

export class AlbumAssetsRemoveDto extends createZodDto(AlbumAssetsRemoveSchema) {}

/** A request adds fewer assets than a removal removes: the home runs about 9 queries per line, and a live photo is 2 lines. */
export const MAX_ASSETS_PER_ADD = 250;

/** `lines` are the acting user's own assets among `assets`; a live photo's video comes before its still. */
export const AlbumAssetsAddSchema = z.object({
  userId: z.uuid(),
  assets: z.array(AssetOriginSchema).min(1).max(MAX_ASSETS_PER_ADD),
  lines: z.array(LINE_DATA_SCHEMAS.asset).max(2 * MAX_ASSETS_PER_ADD),
});

export type AlbumAssetsAdd = z.infer<typeof AlbumAssetsAddSchema>;

export class AlbumAssetsAddDto extends createZodDto(AlbumAssetsAddSchema) {}

/** One result per asset requested, in order. */
export const AlbumAssetsAddAnswerSchema = z.object({
  results: z.array(z.object({ success: z.boolean(), error: z.enum(BulkIdErrorReason).optional() })),
});

export type AlbumAssetsAddAnswer = z.infer<typeof AlbumAssetsAddAnswerSchema>;

export const MemberSchema = z.object({ userId: z.uuid(), instance: InstanceSchema });

export const AlbumMemberRemoveSchema = z.object({ userId: z.uuid(), member: MemberSchema });

export type AlbumMemberRemove = z.infer<typeof AlbumMemberRemoveSchema>;

export class AlbumMemberRemoveDto extends createZodDto(AlbumMemberRemoveSchema) {}

// An album has one owner, and ownership does not move. The `boolean` keeps the type that of Immich's role.
const MemberRoleSchema = z
  .enum(AlbumUserRole)
  .refine((role): boolean => role !== AlbumUserRole.Owner, 'Ownership cannot be given');

/** How many members one request may add: the home runs a few queries and queues a job for each. */
export const MAX_MEMBERS_PER_ADD = 100;

export const AlbumMembersAddSchema = z.object({
  userId: z.uuid(),
  members: z
    .array(MemberSchema.extend({ role: MemberRoleSchema }))
    .min(1)
    .max(MAX_MEMBERS_PER_ADD),
});

export type AlbumMembersAdd = z.infer<typeof AlbumMembersAddSchema>;

export class AlbumMembersAddDto extends createZodDto(AlbumMembersAddSchema) {}

export const AlbumMemberUpdateSchema = z.object({
  userId: z.uuid(),
  member: MemberSchema,
  role: MemberRoleSchema,
});

export type AlbumMemberUpdate = z.infer<typeof AlbumMemberUpdateSchema>;

export class AlbumMemberUpdateDto extends createZodDto(AlbumMemberUpdateSchema) {}
