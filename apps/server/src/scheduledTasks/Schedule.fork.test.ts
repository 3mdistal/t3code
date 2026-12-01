import { describe, expect, it } from "@effect/vitest";
import type { ScheduledTaskSchedule } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import { isMissedFixedTimeRun } from "./Schedule.ts";

// Nov 29, 2026 is a Sunday.
const at = (day: number, hour: number, minute = 0) =>
  DateTime.makeZonedUnsafe(
    { year: 2026, month: 11, day, hour, minute, second: 0, millisecond: 0 },
    { timeZone: "America/New_York", adjustForTimeZone: true },
  );

describe("a fixed-time slot missed while the server was off", () => {
  const sundays: ScheduledTaskSchedule = { type: "fixed_time", timeOfDay: "20:00", weekdays: [0] };
  const daily: ScheduledTaskSchedule = { type: "fixed_time", timeOfDay: "09:00" };

  it("runs late when the server is back the same day", () => {
    expect(isMissedFixedTimeRun(sundays, at(29, 20), at(29, 21, 4))).toBe(false);
    expect(isMissedFixedTimeRun(daily, at(29, 9), at(29, 23, 59))).toBe(false);
  });

  it("is skipped when the server is back on a later day", () => {
    expect(isMissedFixedTimeRun(sundays, at(29, 20), at(30, 0, 8))).toBe(true);
    expect(isMissedFixedTimeRun(daily, at(29, 9), at(30, 8))).toBe(true);
  });

  it("runs today's slot once when older slots were missed too", () => {
    expect(isMissedFixedTimeRun(daily, at(27, 9), at(29, 10))).toBe(false);
  });

  it("still runs within the grace period after midnight", () => {
    const lateNight: ScheduledTaskSchedule = { type: "fixed_time", timeOfDay: "23:55" };
    expect(isMissedFixedTimeRun(lateNight, at(29, 23, 55), at(30, 0, 3))).toBe(false);
    expect(isMissedFixedTimeRun(lateNight, at(29, 23, 55), at(30, 0, 30))).toBe(true);
  });

  it("leaves one-time and interval runs alone", () => {
    expect(
      isMissedFixedTimeRun(
        { type: "once", runAt: "2026-11-27T14:00:00.000Z" },
        at(27, 9),
        at(30, 8),
      ),
    ).toBe(false);
    expect(
      isMissedFixedTimeRun({ type: "interval", everyMs: 3_600_000 }, at(27, 9), at(30, 8)),
    ).toBe(false);
  });
});
