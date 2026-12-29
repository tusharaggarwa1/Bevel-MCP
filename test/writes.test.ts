import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { WRITE_TOOLS, type WriteTool } from "../src/config.js";
import { harness, json } from "./helpers.js";

/** Invented arguments that pass each tool's input checks. */
const ARGS: Record<WriteTool, Record<string, unknown>> = {
  bevel_set_journal_boolean: { factorKey: "addedSugar", value: true },
  bevel_clear_journal_boolean: { factorKey: "addedSugar" },
  bevel_log_food: { fdbId: "fdb_invented" },
  bevel_update_food_log: { id: "INVENTED", date: "2026-11-10", servings: 2 },
  bevel_delete_food_log: { id: "INVENTED", date: "2026-11-10" },
  bevel_set_macro_goals: { proteinG: 100, carbsG: 100, fatG: 50 },
  bevel_save_routine: { name: "Invented", exercises: [{ presetWorkoutId: "benchDip", sets: [{ reps: 5 }] }] },
  bevel_delete_routine: { id: "INVENTED" },
  bevel_create_custom_exercise: { name: "Invented", equipment: "band", defaultExerciseType: "reps", primaryMuscleGroups: ["calves"] },
};

describe("write tools are switched on one by one", () => {
  it("lists every tool that isn't read-only", async () => {
    const h = await harness();
    const { tools } = await h.client.listTools();
    const writers = tools.filter((tool) => !tool.annotations?.readOnlyHint).map((tool) => tool.name);
    assert.deepEqual(writers.sort(), [...WRITE_TOOLS].sort());
    await h.close();
  });

  for (const allowed of WRITE_TOOLS) {
    it(`${allowed} alone: every other write tool is refused before any request`, async () => {
      const h = await harness({ env: { BEVEL_ALLOWED_WRITES: allowed }, responder: () => json({}, 404) });
      for (const tool of WRITE_TOOLS) {
        const before = h.calls.length;
        const result = await h.call(tool, ARGS[tool]);
        const refused = result.text.includes(`${tool} is switched off`);
        assert.equal(refused, tool !== allowed, `${tool}: ${result.text}`);
        assert.equal(h.calls.some((call) => call.url.endsWith("/push")), false, "nothing is written in this test");
        if (refused) assert.equal(h.calls.length, before);
      }
      const status = JSON.parse((await h.call("bevel_auth_status")).text);
      assert.deepEqual(status.allowedWrites, [allowed]);
      await h.close();
    });
  }
});

describe("bevel_get_journal history", () => {
  const DAY = 86_400_000;
  const NOON = Date.UTC(2026, 10, 10, 17);
  const entries = Array.from({ length: 620 }, (_, i) => ({
    uuid: `INVENTED-${i}`, presetFactorKey: "inventedFactor", boolValue: i % 2 === 0, isNotSet: false,
    identifyingDate: NOON - i * DAY, startTime: NOON - i * DAY, endTime: NOON - i * DAY, createdAt: NOON, updatedAt: "2026-11-10T19:00:00.000Z",
  }));
  const responder = () => json({ moreAvailable: false, offset: 100, journalData: {
    booleanJournals: entries, booleanJournalDefaults: [], categoricalJournalDefaults: [], numericJournalDefaults: [],
  } });

  it("says what it left out, lists everything on request, and filters by day range", async () => {
    const h = await harness({ responder, env: { BEVEL_TIMEZONE: "America/New_York" } });
    const read = async (args: Record<string, unknown>) => JSON.parse((await h.call("bevel_get_journal", args)).text);
    assert.equal((await read({})).omittedEntries, 120);
    const all = await read({ maxEntries: 5000 });
    assert.equal(all.booleanJournals.length, 620);
    assert.equal(all.omittedEntries, undefined);
    const range = await read({ from: "2026-11-08", to: "2026-11-09" });
    assert.deepEqual(range.booleanJournals.map((e: any) => [e.day, e.factorKey, e.value]),
      [["2026-11-09", "inventedFactor", false], ["2026-11-08", "inventedFactor", true]]);
    await h.close();
  });
});
