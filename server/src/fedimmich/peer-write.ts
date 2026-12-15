import { createZodDto } from 'nestjs-zod';
import z from 'zod';
import { AssetOrder } from 'src/enum.js';
import { isValidPeer } from 'src/fedimmich/uri.js';

/** `userId` is the acting user's ID on the calling instance. */
export const AlbumWriteSchema = z
  .object({
    userId: z.uuid(),
    name: z.string().optional(),
    description: z.string().nullable().optional(),
    order: z.enum(AssetOrder).optional(),
    isActivityEnabled: z.boolean().optional(),
    thumbnailAssetId: z.uuid().optional(),
    thumbnailAssetInstance: z.string().refine(isValidPeer, 'Not an instance name').optional(),
  })
  .refine(
    (write) => (write.thumbnailAssetId === undefined) === (write.thumbnailAssetInstance === undefined),
    'A thumbnail asset and its instance come together',
  );

export type AlbumWrite = z.infer<typeof AlbumWriteSchema>;

export class AlbumWriteDto extends createZodDto(AlbumWriteSchema) {}
