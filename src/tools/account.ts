import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { PulledActivityStatusSchema, PulledChatMetadataSchema } from "../api/account.js";
import { fromCalendarDate } from "../api/goals.js";
import { parseItems } from "../api/pull.js";
import { parseDay, todayInTimeZone } from "../time.js";
import { errorResult, jsonResult, safeHandler, type ToolDeps } from "./shared.js";

const dayString = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "expected YYYY-MM-DD");

export function registerAccountTools(server: McpServer, deps: ToolDeps): void {
  const { logger } = deps;

  server.registerTool(
    "bevel_get_profile",
    {
      title: "Get Bevel profile",
      description:
        "Weight, height, birthdate, sex, training goal and sleep goal from the Bevel profile. null means not set. " +
        "These are current values, not a history. Name, email and account ids are left out. Read-only.",
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    safeHandler("bevel_get_profile", logger, async () => {
      const profile = await deps.account.getProfile();
      if (!profile) return errorResult("Bevel's profile has a shape this client does not recognise.");
      return jsonResult({
        weightLbs: profile.weightLbs ?? null,
        heightInches: profile.heightInchesDecimal ?? profile.heightInches ?? null,
        birthdate: profile.birthdate ? fromCalendarDate(profile.birthdate) : null,
        biologicalSex: profile.biologicalSex ?? null,
        trainingGoal: profile.trainingGoal ?? null,
        sleepGoalHours: profile.sleepGoalHours ?? null,
      });
    }),
  );

  server.registerTool(
    "bevel_get_activity_status",
    {
      title: "Get Bevel activity status history",
      description:
        "Lists the activity statuses set in Bevel, newest first, each with a start day and an end day (null = no end set), " +
        "and marks the ones covering today. With from/to, lists statuses that overlap those days. Read-only.",
      inputSchema: {
        from: dayString.optional().describe("First day (YYYY-MM-DD), inclusive."),
        to: dayString.optional().describe("Last day (YYYY-MM-DD), inclusive."),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    safeHandler("bevel_get_activity_status", logger, async (args) => {
      for (const day of [args.from, args.to]) if (day) parseDay(day);
      const today = todayInTimeZone(deps.config.timeZone, Date.now());
      const pulled = await deps.account.pullActivityStatuses();
      const { items, unparsed } = parseItems(PulledActivityStatusSchema, pulled.statuses);
      const statuses = items
        .map((s) => ({
          id: s.id,
          status: s.status,
          start: fromCalendarDate(s.startDate),
          end: s.endDate ? fromCalendarDate(s.endDate) : null,
        }))
        .filter((s) => (!args.to || s.start <= args.to) && (!args.from || s.end === null || s.end >= args.from))
        .sort((a, b) => b.start.localeCompare(a.start))
        .map((s) => ({ ...s, ...(s.start <= today && (s.end === null || s.end >= today) ? { current: true } : {}) }));
      return jsonResult({
        statuses,
        ...(pulled.truncated ? { truncated: true } : {}),
        ...(unparsed.length ? { unparsedStatuses: unparsed.slice(0, 1), unparsedCount: unparsed.length } : {}),
      });
    }),
  );

  server.registerTool(
    "bevel_list_coach_chats",
    {
      title: "List Bevel coach chats",
      description: "Lists coach chats, most recently updated first, with created and updated times. Messages are not included. Read-only.",
      inputSchema: { limit: z.number().int().min(1).max(500).optional().describe("Maximum chats to list (default 50).") },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    safeHandler("bevel_list_coach_chats", logger, async (args) => {
      const pulled = await deps.account.pullChatMetadata();
      const { items, unparsed } = parseItems(PulledChatMetadataSchema, pulled.chats);
      return jsonResult({
        total: items.length,
        chats: items
          .sort((a, b) => b.updatedAt - a.updatedAt)
          .slice(0, args.limit ?? 50)
          .map((c) => ({ id: c.chatId, createdAt: new Date(c.createdAt).toISOString(), updatedAt: new Date(c.updatedAt).toISOString() })),
        ...(pulled.truncated ? { truncated: true } : {}),
        ...(unparsed.length ? { unparsedCount: unparsed.length } : {}),
      });
    }),
  );
}
