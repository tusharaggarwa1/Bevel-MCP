/**
 * Profile, activity status and coach-chat list (read-only; shapes seen in live pulls, 2026-12-30).
 *
 *   GET /api/users/user                              → { user: {...} }
 *   GET /api/user-data/v1/activity-status/pull       → { moreAvailable, offset, activityStatuses: [...] }
 *   GET /api/coaching/v2/chat/metadata/pull          → { moreAvailable, offset, chatMetadata: [...] }
 */
import { z } from "zod";
import type { BevelHttpClient } from "../http/client.js";
import { CalendarDateSchema } from "./goals.js";
import { PullEnvelopeShape, TimestampMs, pullAllPages } from "./pull.js";

export const ACCOUNT_PATHS = {
  user: "/api/users/user",
  activityStatus: "/api/user-data/v1/activity-status/pull",
  chatMetadata: "/api/coaching/v2/chat/metadata/pull",
} as const;

/** Only the fields the profile tool returns. The response also has the name, email and device tokens, which are dropped here. */
const ProfileSchema = z.object({
  weightLbs: z.number().nullish(),
  heightInches: z.number().nullish(),
  heightInchesDecimal: z.number().nullish(),
  birthdate: CalendarDateSchema.nullish(),
  biologicalSex: z.string().nullish(),
  trainingGoal: z.unknown(),
  sleepGoalHours: z.number().nullish(),
});
export type Profile = z.infer<typeof ProfileSchema>;

export const PulledActivityStatusSchema = z
  .object({
    id: z.string(),
    status: z.string(),
    startDate: CalendarDateSchema,
    endDate: CalendarDateSchema.nullish(),
    updatedAt: TimestampMs,
  })
  .loose();
export type PulledActivityStatus = z.infer<typeof PulledActivityStatusSchema>;

export const PulledChatMetadataSchema = z
  .object({ chatId: z.string(), createdAt: TimestampMs, updatedAt: TimestampMs })
  .loose();
export type PulledChatMetadata = z.infer<typeof PulledChatMetadataSchema>;

const ActivityStatusPageSchema = z.object({ ...PullEnvelopeShape, activityStatuses: z.array(z.unknown()) }).loose();
const ChatMetadataPageSchema = z.object({ ...PullEnvelopeShape, chatMetadata: z.array(z.unknown()) }).loose();

export class AccountApi {
  constructor(private readonly http: BevelHttpClient) {}

  /** Undefined when the response is not recognised. It is never put in an error, because it holds personal details. */
  async getProfile(): Promise<Profile | undefined> {
    const raw = await this.http.request("GET", ACCOUNT_PATHS.user);
    return z.object({ user: ProfileSchema }).safeParse(raw).data?.user;
  }

  async pullActivityStatuses(): Promise<{ statuses: unknown[]; truncated: boolean }> {
    const { pages, truncated } = await pullAllPages(
      ACCOUNT_PATHS.activityStatus,
      (query) => this.http.request("GET", ACCOUNT_PATHS.activityStatus, { query }),
      ActivityStatusPageSchema,
      { lastSyncDate: 0, limit: 100, maxPages: 20 },
    );
    return { statuses: pages.flatMap((p) => p.activityStatuses), truncated };
  }

  async pullChatMetadata(): Promise<{ chats: unknown[]; truncated: boolean }> {
    const { pages, truncated } = await pullAllPages(
      ACCOUNT_PATHS.chatMetadata,
      (query) => this.http.request("GET", ACCOUNT_PATHS.chatMetadata, { query }),
      ChatMetadataPageSchema,
      { lastSyncDate: 0, limit: 500, maxPages: 10 },
    );
    return { chats: pages.flatMap((p) => p.chatMetadata), truncated };
  }
}
