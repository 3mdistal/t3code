import { describe, expect, it } from "@effect/vitest";
import type { ScheduledTaskSchedule } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

import { isMissedFixedTimeRun, slotPassedToday } from "./Schedule.ts";

// Nov 29, 2026 is a Sunday.
const at = (day: number, hour: number, minute = 0, month = 11, timeZone = "America/New_York") =>
  DateTime.makeZonedUnsafe(
    { year: 2026, month, day, hour, minute, second: 0, millisecond: 0 },
    { timeZone, adjustForTimeZone: true },
  );

describe("a fixed-time slot T3 missed today", () => {
  const sundays: ScheduledTaskSchedule = { type: "fixed_time", timeOfDay: "20:00", weekdays: [0] };
  const daily: ScheduledTaskSchedule = { type: "fixed_time", timeOfDay: "09:00" };

  it("has passed once its time today has come", () => {
    expect(slotPassedToday(sundays, at(29, 21, 4))).toBe(true);
    expect(slotPassedToday(sundays, at(29, 20))).toBe(true);
    expect(slotPassedToday(daily, at(29, 23, 59))).toBe(true);
  });

  it("has not passed before its time, or on a day it doesn't run", () => {
    expect(slotPassedToday(sundays, at(29, 19, 59))).toBe(false);
    expect(slotPassedToday(sundays, at(30, 0, 8))).toBe(false);
    expect(slotPassedToday(daily, at(30, 8))).toBe(false);
  });

  it("is found on a day whose daylight-saving gap comes late in the evening", () => {
    // Nuuk springs forward from 23:00 on Saturday, Mar 28, 2026 to midnight.
    const saturdays: ScheduledTaskSchedule = {
      type: "fixed_time",
      timeOfDay: "20:00",
      weekdays: [6],
    };
    expect(slotPassedToday(saturdays, at(28, 21, 4, 3, "America/Nuuk"))).toBe(true);
    expect(
      slotPassedToday({ type: "fixed_time", timeOfDay: "20:00" }, at(28, 21, 4, 3, "America/Nuuk")),
    ).toBe(true);
  });

  it("is never true for one-time and interval schedules", () => {
    expect(slotPassedToday({ type: "once", runAt: "2026-11-29T14:00:00.000Z" }, at(29, 10))).toBe(
      false,
    );
    expect(slotPassedToday({ type: "interval", everyMs: 3_600_000 }, at(29, 10))).toBe(false);
  });

  it("leaves the ten-minute skip that workflow triggers use alone", () => {
    expect(isMissedFixedTimeRun(sundays, at(29, 20), at(29, 20, 10))).toBe(false);
    expect(isMissedFixedTimeRun(sundays, at(29, 20), at(29, 21, 4))).toBe(true);
  });
});
