import { createZodDto } from '@immich/nestjs-standard-schema/zod';
import z from 'zod';
import { ReactionLevel, ReactionType } from 'src/dtos/activity.dto.js';
import { AssetOriginSchema, MemberSchema } from 'src/fedimmich/peer-write.js';

export const ActivitySearchSchema = z.object({
  userId: z.uuid(),
  asset: AssetOriginSchema.optional(),
  author: MemberSchema.optional(),
  type: z.enum(ReactionType).optional(),
  level: z.enum(ReactionLevel).optional(),
});

export type ActivitySearch = z.infer<typeof ActivitySearchSchema>;

export class ActivitySearchDto extends createZodDto(ActivitySearchSchema) {}

/** An activity with its author and photo named by instance and ID there. */
export const PeerActivitySchema = z.object({
  id: z.uuid(),
  createdAt: z.iso.datetime(),
  type: z.enum(ReactionType),
  comment: z.string().nullable(),
  user: MemberSchema,
  asset: AssetOriginSchema.nullable(),
});

export type PeerActivity = z.infer<typeof PeerActivitySchema>;

export const ActivitySearchAnswerSchema = z.object({ activities: z.array(PeerActivitySchema) });

export type ActivitySearchAnswer = z.infer<typeof ActivitySearchAnswerSchema>;

export const ActivityStatisticsSchema = z.object({ userId: z.uuid(), asset: AssetOriginSchema.optional() });

export type ActivityStatistics = z.infer<typeof ActivityStatisticsSchema>;

export class ActivityStatisticsDto extends createZodDto(ActivityStatisticsSchema) {}

export const ActivityStatisticsAnswerSchema = z.object({ comments: z.int().min(0), likes: z.int().min(0) });

export type ActivityStatisticsAnswer = z.infer<typeof ActivityStatisticsAnswerSchema>;

export const ActivityCreateSchema = z
  .object({
    userId: z.uuid(),
    type: z.enum(ReactionType),
    comment: z.string().optional(),
    asset: AssetOriginSchema.optional(),
  })
  .refine((data) => data.type !== ReactionType.COMMENT || (data.comment && data.comment.trim() !== ''), {
    error: 'Comment is required when type is COMMENT',
    path: ['comment'],
  })
  .refine((data) => data.type === ReactionType.COMMENT || !data.comment, {
    error: 'Comment must not be provided when type is not COMMENT',
    path: ['comment'],
  });

export type ActivityCreate = z.infer<typeof ActivityCreateSchema>;

export class ActivityCreateDto extends createZodDto(ActivityCreateSchema) {}

export const ActivityCreateAnswerSchema = z.object({ duplicate: z.boolean(), activity: PeerActivitySchema });

export type ActivityCreateAnswer = z.infer<typeof ActivityCreateAnswerSchema>;

export const ActivityDeleteSchema = z.object({ userId: z.uuid() });

export type ActivityDelete = z.infer<typeof ActivityDeleteSchema>;

export class ActivityDeleteDto extends createZodDto(ActivityDeleteSchema) {}
