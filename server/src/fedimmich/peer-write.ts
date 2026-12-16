import { createZodDto } from 'nestjs-zod';
import z from 'zod';
import { BulkIdErrorReason } from 'src/dtos/asset-ids.response.dto.js';
import { AlbumUserRole, AssetOrder } from 'src/enum.js';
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
export const AlbumAssetsRemoveSchema = z.object({
  userId: z.uuid(),
  assets: z
    .array(z.object({ assetId: z.uuid(), assetInstance: InstanceSchema }))
    .min(1)
    .max(MAX_ASSETS_PER_WRITE),
});

export type AlbumAssetsRemove = z.infer<typeof AlbumAssetsRemoveSchema>;

export class AlbumAssetsRemoveDto extends createZodDto(AlbumAssetsRemoveSchema) {}

/** One per asset of the request, in its order. */
export const AssetWriteResultSchema = z.object({
  success: z.boolean(),
  error: z.enum(BulkIdErrorReason).optional(),
});

export type AssetWriteResult = z.infer<typeof AssetWriteResultSchema>;

const MemberSchema = z.object({ userId: z.uuid(), instance: InstanceSchema });

export const AlbumMemberRemoveSchema = z.object({ userId: z.uuid(), member: MemberSchema });

export type AlbumMemberRemove = z.infer<typeof AlbumMemberRemoveSchema>;

export class AlbumMemberRemoveDto extends createZodDto(AlbumMemberRemoveSchema) {}

export const AlbumMemberUpdateSchema = z.object({
  userId: z.uuid(),
  member: MemberSchema,
  // An album has one owner, and ownership does not move.
  role: z.enum(AlbumUserRole).refine((role) => role !== AlbumUserRole.Owner, 'Ownership cannot be given'),
});

export type AlbumMemberUpdate = z.infer<typeof AlbumMemberUpdateSchema>;

export class AlbumMemberUpdateDto extends createZodDto(AlbumMemberUpdateSchema) {}
