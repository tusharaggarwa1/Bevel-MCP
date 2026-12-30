import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { harness, json } from "./helpers.js";

const date = (year: number, month: number, day: number) => ({ year, month, day });
const at = (path: string, body: unknown) => (call: { url: string }) =>
  new URL(call.url).pathname === path ? json(body) : json({ error: "not mocked" }, 404);

describe("bevel_get_profile", () => {
  const user = {
    id: "user-secret-id", email: "someone@example.com", firstName: "Invented", lastName: "Person", deviceTokens: ["device-secret"],
    weightLbs: 150, heightInches: 68, heightInchesDecimal: 68.5, birthdate: date(1990, 2, 3), biologicalSex: null, trainingGoal: null,
    sleepGoalHours: 8,
  };

  it("returns body and goal values, and none of the account details", async () => {
    const h = await harness({ responder: at("/api/users/user", { user }) });
    const { text } = await h.call("bevel_get_profile");
    assert.deepEqual(JSON.parse(text), {
      weightLbs: 150, heightInches: 68.5, birthdate: "1990-02-03", biologicalSex: null, trainingGoal: null, sleepGoalHours: 8,
    });
    await h.close();
  });

  it("does not leak account details when the shape changes", async () => {
    const h = await harness({ responder: at("/api/users/user", { user: { ...user, weightLbs: "150" } }) });
    const result = await h.call("bevel_get_profile");
    assert.equal(result.isError, true);
    assert.doesNotMatch(result.text, /someone|Invented|secret/);
    await h.close();
  });
});

describe("bevel_get_activity_status", () => {
  const status = (id: string, startDate: unknown, endDate?: unknown) => ({
    id, status: "testStatus", startDate, ...(endDate ? { endDate } : {}), updatedAt: "2026-11-10T12:00:00.000Z",
  });
  const activityStatuses = [
    status("OLD", date(2026, 1, 5), date(2026, 1, 9)),
    status("OPEN", date(2026, 3, 1)),
    { id: "ODD" },
  ];
  const responder = at("/api/user-data/v1/activity-status/pull", { moreAvailable: false, offset: 100, activityStatuses });

  it("lists statuses newest first, marks the current one and reports unknown shapes", async () => {
    const h = await harness({ responder });
    const out = JSON.parse((await h.call("bevel_get_activity_status")).text);
    assert.deepEqual(out.statuses, [
      { id: "OPEN", status: "testStatus", start: "2026-03-01", end: null, current: true },
      { id: "OLD", status: "testStatus", start: "2026-01-05", end: "2026-01-09" },
    ]);
    assert.equal(out.unparsedCount, 1);
    await h.close();
  });

  it("filters by overlap, including both end days", async () => {
    const h = await harness({ responder });
    const ids = async (args: Record<string, string>) =>
      JSON.parse((await h.call("bevel_get_activity_status", args)).text).statuses.map((s: any) => s.id);
    assert.deepEqual(await ids({ from: "2026-01-09", to: "2026-02-01" }), ["OLD"]);
    assert.deepEqual(await ids({ from: "2026-01-10" }), ["OPEN"]);
    assert.deepEqual(await ids({ to: "2026-01-04" }), []);
    await h.close();
  });
});

describe("bevel_list_coach_chats", () => {
  it("lists chats by last update, with a limit", async () => {
    const chat = (chatId: string, updatedAt: string) => ({ chatId, createdAt: Date.parse("2026-11-01T12:00:00Z"), updatedAt });
    const chatMetadata = [chat("A", "2026-11-02T12:00:00.000Z"), chat("B", "2026-11-04T12:00:00.000Z")];
    const h = await harness({ responder: at("/api/coaching/v2/chat/metadata/pull", { moreAvailable: false, offset: 500, chatMetadata }) });
    const out = JSON.parse((await h.call("bevel_list_coach_chats", { limit: 1 })).text);
    assert.deepEqual(out, {
      total: 2,
      chats: [{ id: "B", createdAt: "2026-11-01T12:00:00.000Z", updatedAt: "2026-11-04T12:00:00.000Z" }],
    });
    await h.close();
  });
});
