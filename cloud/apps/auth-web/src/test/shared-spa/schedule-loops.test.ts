import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  dueScheduleEntries,
  numberedLoop,
  scheduleLoopMinutes,
  scheduleLoopRun,
  scheduleRows,
  withLoop,
  type ScheduleEntryLike,
} from "../../../../../../frontend/src/utils/scheduleLoops";
import { scheduleRowTitle } from "../../../../../../frontend/src/utils/scheduleEvents";

// Loops on the schedule (docs/schedule.md). The rule of when an entry is due
// is the devices' (fos_schedule_due.h); one corpus holds both.

interface Corpus {
  cases: { name: string; events: ScheduleEntryLike[]; expect: Record<string, string[]> }[];
}

const corpus = JSON.parse(
  readFileSync(new URL("../../../../../../docs/schedule-fixtures.json", import.meta.url), "utf8"),
) as Corpus;

function minuteOfWeek(at: string): number {
  const [weekday, clock] = at.split(" ") as [string, string];
  const [hour, minute] = clock.split(":").map(Number) as [number, number];
  return ((Number(weekday) - 1) * 24 + hour) * 60 + minute;
}

describe("the schedule's corpus", () => {
  it.each(corpus.cases.map((item) => [item.name, item] as const))("%s", (_name, item) => {
    for (const [at, ids] of Object.entries(item.expect)) {
      expect({ at, ids: dueScheduleEntries(item.events, minuteOfWeek(at)).map((entry) => entry.id) }).toEqual({ at, ids });
    }
  });
});

function entry(id: string, hour: number, overrides: Partial<ScheduleEntryLike> = {}): ScheduleEntryLike {
  return { event: "setCurrentScene", hour, id, minute: 0, payload: { sceneId: id }, weekday: 0, ...overrides };
}

describe("a loop's entries", () => {
  const loop = numberedLoop([entry("a", 8, { loop: "l" }), entry("b", 0, { loop: "l" }), entry("c", 0, { loop: "l" })], 10);

  it("are numbered in their order, on the first's start", () => {
    expect(loop.map(({ at, every, hour }) => ({ at, every, hour }))).toEqual([
      { at: 0, every: 30, hour: 8 },
      { at: 10, every: 30, hour: 8 },
      { at: 20, every: 30, hour: 8 },
    ]);
    expect(scheduleLoopMinutes(loop)).toBe(10);
  });

  it("are one row of the schedule, in the order of their turns", () => {
    const rows = scheduleRows([entry("early", 7), loop[2]!, loop[0]!, loop[1]!, entry("late", 18)]);
    expect(rows.map((row) => [row.id, row.first.id, row.loop?.map((turn) => turn.id) ?? null])).toEqual([
      ["early", "early", null],
      ["l", "a", ["a", "b", "c"]],
      ["late", "late", null],
    ]);
    expect(rows.map((row) => scheduleRowTitle(row, (id) => id.toUpperCase()))).toEqual(["EARLY", "Loop: A, B, C", "LATE"]);
  });

  it("are replaced where they stood", () => {
    const events = [entry("early", 7), ...loop, entry("late", 18)];
    expect(withLoop(events, "l", [loop[1]!]).map(({ id }) => id)).toEqual(["early", "b", "late"]);
    expect(withLoop(events, "l", []).map(({ id }) => id)).toEqual(["early", "late"]);
  });

  it("run until the next entry that shows a scene, or their own next start", () => {
    expect(scheduleLoopRun(loop, loop)).toBe(24 * 60);
    expect(scheduleLoopRun([...loop, entry("late", 18)], loop)).toBe(10 * 60);
    expect(scheduleLoopRun([...loop, entry("late", 18, { disabled: true })], loop)).toBe(24 * 60);
    expect(scheduleLoopRun([...loop, entry("nightly", 9, { event: "restart" })], loop)).toBe(24 * 60);
    const monday = loop.map((turn) => ({ ...turn, weekday: 1 }));
    expect(scheduleLoopRun(monday, monday)).toBe(7 * 24 * 60);
  });
});
