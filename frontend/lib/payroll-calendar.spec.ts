import { describe, expect, it } from "vitest";

import {
  addMonthsClamped,
  buildCalendarDraftRun,
  civilDateInZone,
  customPeriodDaysFromDays,
  deriveRunState,
  deserializeCalendars,
  formatHolidayList,
  isBusinessDay,
  parseHolidayList,
  periodAt,
  periodForInstant,
  periodIndexForDate,
  periodsOverlapping,
  planCalendarAutomation,
  scheduledIntentParamsForDraft,
  serializeCalendars,
  upcomingPeriods,
  validatePayrollCalendar,
  zonedTimeToInstant,
  type PayrollCalendar,
} from "./payroll-calendar";
import type { RosterEmployee } from "./payroll-roster";

/**
 * Fixture table for issue #781. Expected instants were computed
 * independently (Python zoneinfo) and are pinned as unix seconds so a
 * regression in the Intl conversion, the business-day walk, or the
 * month-end clamp fails loudly. Dates are civil dates in the calendar's
 * explicit IANA zone.
 */

const berlinMonthly: PayrollCalendar = {
  id: "berlin-monthly",
  frequency: "monthly",
  anchorDate: "2026-01-01",
  timeZone: "Europe/Berlin",
  cutoff: { businessDaysBeforePayDate: 2, time: "17:00" },
  adjustment: "preceding",
  holidays: [],
};

const roster: RosterEmployee[] = [
  {
    id: "emp-1", payoutAddress: "G".padEnd(56, "A"), assetId: "asset-x",
    salaryPerPeriod: 3_100_000_000n, periodSeconds: 2_592_000,
    startDate: "2025-06-01", status: "active",
  },
  {
    id: "emp-2", payoutAddress: "G".padEnd(56, "B"), assetId: "asset-y",
    salaryPerPeriod: 1_550_000_000n, periodSeconds: 2_592_000,
    startDate: "2026-01-16", status: "active", // mid-period joiner
  },
  {
    id: "emp-3", payoutAddress: "G".padEnd(56, "C"), assetId: "asset-x",
    salaryPerPeriod: 900_000_000n, periodSeconds: 2_592_000,
    startDate: "2025-01-01", endDate: "2025-12-31", status: "ended",
  },
];

describe("period/cutoff fixture table", () => {
  // [calendar, index, start, end, nominalPay, pay, cutoffDate, cutoffInstant, payInstant]
  const fixtures: Array<{
    name: string; calendar: PayrollCalendar; index: number;
    start: string; end: string; nominalPay: string; pay: string;
    cutoffDate: string; cutoffInstant: number; payInstant: number;
  }> = [
    {
      // Nominal pay Sun 2026-02-01 -> preceding Fri Jan 30.
      // Cutoff T-2 business days from Feb 1: Jan 30 (1), Jan 29 (2).
      name: "monthly Berlin, weekend pay date moves preceding",
      calendar: berlinMonthly, index: 0,
      start: "2026-01-01", end: "2026-02-01",
      nominalPay: "2026-02-01", pay: "2026-01-30",
      cutoffDate: "2026-01-29", cutoffInstant: 1_769_702_400, payInstant: 1_769_760_000,
    },
    {
      name: "biweekly UTC",
      calendar: {
        id: "utc-biweekly", frequency: "biweekly", anchorDate: "2026-01-05",
        timeZone: "UTC", cutoff: { businessDaysBeforePayDate: 2, time: "17:00" },
        adjustment: "preceding", holidays: [],
      },
      index: 0,
      start: "2026-01-05", end: "2026-01-19",
      nominalPay: "2026-01-19", pay: "2026-01-19",
      cutoffDate: "2026-01-15", cutoffInstant: 1_768_496_400, payInstant: 1_768_813_200,
    },
    {
      // US spring-forward inside the period (2026-03-08): the period is
      // 7 civil days but 601200 elapsed seconds; cutoff is still EST,
      // pay instant is EDT.
      name: "weekly New York across spring-forward DST",
      calendar: {
        id: "ny-weekly", frequency: "weekly", anchorDate: "2026-03-02",
        timeZone: "America/New_York",
        cutoff: { businessDaysBeforePayDate: 2, time: "17:00" },
        adjustment: "preceding", holidays: [],
      },
      index: 0,
      start: "2026-03-02", end: "2026-03-09",
      nominalPay: "2026-03-09", pay: "2026-03-09",
      cutoffDate: "2026-03-05", cutoffInstant: 1_772_748_000, payInstant: 1_773_061_200,
    },
    {
      // US fall-back inside the period (2026-11-01): 608400 elapsed seconds.
      name: "weekly New York across fall-back DST",
      calendar: {
        id: "ny-weekly-fall", frequency: "weekly", anchorDate: "2026-10-26",
        timeZone: "America/New_York",
        cutoff: { businessDaysBeforePayDate: 2, time: "17:00" },
        adjustment: "preceding", holidays: [],
      },
      index: 0,
      start: "2026-10-26", end: "2026-11-02",
      nominalPay: "2026-11-02", pay: "2026-11-02",
      cutoffDate: "2026-10-29", cutoffInstant: 1_793_307_600, payInstant: 1_793_628_000,
    },
    {
      // Operator holidays on nominal pay date AND the preceding day:
      // pay moves to Dec 30, cutoff walk skips both holidays to Dec 29.
      name: "monthly Berlin, holiday pay date moves preceding",
      calendar: {
        ...berlinMonthly, id: "berlin-dec", anchorDate: "2026-12-01",
        holidays: [
          { date: "2027-01-01", name: "New Year" },
          { date: "2026-12-31", name: "Office closed" },
        ],
      },
      index: 0,
      start: "2026-12-01", end: "2027-01-01",
      nominalPay: "2027-01-01", pay: "2026-12-30",
      cutoffDate: "2026-12-29", cutoffInstant: 1_798_560_000, payInstant: 1_798_617_600,
    },
    {
      // Cutoff offset 0 landing on a holiday adjusts itself (preceding),
      // to the same day the pay date moved to.
      name: "cutoff on a holiday adjusts itself",
      calendar: {
        ...berlinMonthly, id: "berlin-may", anchorDate: "2026-04-01",
        cutoff: { businessDaysBeforePayDate: 0, time: "17:00" },
        holidays: [{ date: "2026-05-01", name: "Labour Day" }],
      },
      index: 0,
      start: "2026-04-01", end: "2026-05-01",
      nominalPay: "2026-05-01", pay: "2026-04-30",
      cutoffDate: "2026-04-30", cutoffInstant: 1_777_561_200, payInstant: 1_777_532_400,
    },
    {
      // Following adjustment: nominal pay Sat Aug 1 -> Mon Aug 3;
      // cutoff still counts back from the nominal date (Jul 30).
      name: "following adjustment moves pay date forward",
      calendar: { ...berlinMonthly, id: "berlin-aug", anchorDate: "2026-07-01", adjustment: "following" },
      index: 0,
      start: "2026-07-01", end: "2026-08-01",
      nominalPay: "2026-08-01", pay: "2026-08-03",
      cutoffDate: "2026-07-30",
      cutoffInstant: zonedTimeToInstant("2026-07-30", "17:00", "Europe/Berlin"),
      payInstant: zonedTimeToInstant("2026-08-03", "09:00", "Europe/Berlin"),
    },
    {
      name: "custom 10-day period",
      calendar: {
        id: "custom-10", frequency: "custom", customPeriodDays: 10,
        anchorDate: "2026-02-24", timeZone: "UTC",
        cutoff: { businessDaysBeforePayDate: 2, time: "17:00" },
        adjustment: "preceding", holidays: [],
      },
      index: 0,
      start: "2026-02-24", end: "2026-03-06",
      nominalPay: "2026-03-06", pay: "2026-03-06",
      cutoffDate: "2026-03-04",
      cutoffInstant: zonedTimeToInstant("2026-03-04", "17:00", "UTC"),
      payInstant: zonedTimeToInstant("2026-03-06", "09:00", "UTC"),
    },
  ];

  for (const f of fixtures) {
    it(f.name, () => {
      const period = periodAt(f.calendar, f.index);
      expect(period.startDate).toBe(f.start);
      expect(period.endDate).toBe(f.end);
      expect(period.nominalPayDate).toBe(f.nominalPay);
      expect(period.payDate).toBe(f.pay);
      expect(period.payDateAdjusted).toBe(f.pay !== f.nominalPay);
      expect(period.cutoffDate).toBe(f.cutoffDate);
      expect(period.cutoffInstant).toBe(f.cutoffInstant);
      expect(period.payInstant).toBe(f.payInstant);
    });
  }

  it("DST periods have 23h/25h days in elapsed seconds", () => {
    const spring = periodAt(fixtures[2]!.calendar, 0);
    expect(spring.periodSeconds).toBe(601_200n); // 7d - 1h
    const fall = periodAt(fixtures[3]!.calendar, 0);
    expect(fall.periodSeconds).toBe(608_400n); // 7d + 1h
    const berlinJan = periodAt(berlinMonthly, 0);
    expect(berlinJan.startInstant).toBe(1_767_222_000);
    expect(berlinJan.endInstant).toBe(1_769_900_400);
    expect(berlinJan.periodSeconds).toBe(31n * 86_400n);
  });

  it("holiday adjustment reason is surfaced for the UI", () => {
    const period = periodAt(fixtures[4]!.calendar, 0);
    expect(period.payDateAdjustmentReason).toContain("holiday (New Year)");
    expect(period.payDateAdjustmentReason).toContain("2026-12-30");
    expect(period.holidaysInPeriod.map((h) => h.date)).toEqual(["2026-12-31"]);
    const cutoffOnHoliday = periodAt(fixtures[5]!.calendar, 0);
    expect(cutoffOnHoliday.cutoffAdjusted).toBe(true);
  });

  it("adjustment none leaves a weekend pay date where it is", () => {
    const period = periodAt({ ...berlinMonthly, adjustment: "none" }, 0);
    expect(period.payDate).toBe("2026-02-01");
    expect(period.payDateAdjusted).toBe(false);
  });

  it("payDateOffsetDays -1 pays on the last day of the period", () => {
    const period = periodAt({ ...berlinMonthly, payDateOffsetDays: -1 }, 0);
    expect(period.nominalPayDate).toBe("2026-01-31"); // Saturday
    expect(period.payDate).toBe("2026-01-30"); // preceding Friday
    expect(period.lastDate).toBe("2026-01-31");
  });
});

describe("month-end anchor, short months, leap years", () => {
  const anchor31: PayrollCalendar = { ...berlinMonthly, id: "anchor-31", anchorDate: "2026-01-31" };

  it("clamps to Feb 28 and returns to Mar 31 without drift", () => {
    const starts = [0, 1, 2, 3, 4, 5].map((i) => periodAt(anchor31, i).startDate);
    expect(starts).toEqual([
      "2026-01-31", "2026-02-28", "2026-03-31",
      "2026-04-30", "2026-05-31", "2026-06-30",
    ]);
    // Periods tile: each end is the next start.
    for (let i = 0; i < 5; i++)
      expect(periodAt(anchor31, i).endDate).toBe(periodAt(anchor31, i + 1).startDate);
  });

  it("leap year: Jan 31 anchor clamps to Feb 29 in 2024", () => {
    const leap: PayrollCalendar = { ...anchor31, anchorDate: "2024-01-31" };
    expect(periodAt(leap, 1).startDate).toBe("2024-02-29");
    expect(periodAt(leap, 2).startDate).toBe("2024-03-31");
    expect(addMonthsClamped("2024-02-29", 12)).toBe("2025-02-28");
    expect(addMonthsClamped("2023-01-31", 1)).toBe("2023-02-28");
  });

  it("negative indices walk backwards from the anchor", () => {
    expect(periodAt(anchor31, -1).startDate).toBe("2025-12-31");
    expect(periodAt(anchor31, -2).startDate).toBe("2025-11-30");
    expect(periodIndexForDate(anchor31, "2026-02-15")).toBe(0);
    expect(periodIndexForDate(anchor31, "2026-02-28")).toBe(1);
    expect(periodIndexForDate(anchor31, "2025-12-15")).toBe(-2);
  });
});

describe("explicit timezone: browser zone never moves a cutoff", () => {
  it("same civil cutoff, different explicit zones, different instants", () => {
    const berlin = periodAt(berlinMonthly, 0);
    const newYork = periodAt({ ...berlinMonthly, id: "ny", timeZone: "America/New_York" }, 0);
    const auckland = periodAt({ ...berlinMonthly, id: "akl", timeZone: "Pacific/Auckland" }, 0);
    expect(berlin.cutoffInstant).toBe(1_769_702_400);
    expect(newYork.cutoffInstant).toBe(1_769_724_000);
    expect(auckland.cutoffInstant).toBe(1_769_659_200);
    // Civil dates are identical: only the zone interpretation differs.
    expect(newYork.cutoffDate).toBe(berlin.cutoffDate);
    expect(auckland.payDate).toBe(berlin.payDate);
  });

  it("host TZ environment does not affect results", () => {
    const before = periodAt(berlinMonthly, 3);
    const original = process.env.TZ;
    try {
      for (const tz of ["America/New_York", "Pacific/Auckland", "UTC"]) {
        process.env.TZ = tz;
        expect(periodAt(berlinMonthly, 3)).toEqual(before);
      }
    } finally {
      if (original === undefined) delete process.env.TZ;
      else process.env.TZ = original;
    }
  });

  it("reference instant is judged in the calendar zone, not UTC", () => {
    // 2026-01-31T23:30Z is already Feb 1 in Berlin -> February period.
    const instant = Date.UTC(2026, 0, 31, 23, 30) / 1000;
    expect(civilDateInZone(instant, "Europe/Berlin")).toBe("2026-02-01");
    expect(periodForInstant(berlinMonthly, instant).index).toBe(1);
    expect(periodForInstant({ ...berlinMonthly, timeZone: "UTC" }, instant).index).toBe(0);
  });

  it("two overlapping calendars stay independent", () => {
    const a = periodAt(berlinMonthly, 0);
    const b = periodAt({
      id: "ny-biweekly", frequency: "biweekly", anchorDate: "2026-01-05",
      timeZone: "America/New_York",
      cutoff: { businessDaysBeforePayDate: 3, time: "12:00" },
      adjustment: "following",
      holidays: [{ date: "2026-01-19", name: "MLK Day" }],
    }, 0);
    expect(a.cutoffDate).toBe("2026-01-29");
    // Nominal pay Jan 19 is a holiday -> following Jan 20; cutoff T-3
    // business days from Jan 19 skips the holiday: Jan 16, 15, 14.
    expect(b.payDate).toBe("2026-01-20");
    expect(b.cutoffDate).toBe("2026-01-14");
    // Recomputing A after B is unchanged (no shared state).
    expect(periodAt(berlinMonthly, 0)).toEqual(a);
  });
});

describe("zonedTimeToInstant DST gap/fold policy", () => {
  it("nonexistent local time shifts forward by the gap", () => {
    // 02:30 does not exist in New York on 2026-03-08 -> 03:30 EDT.
    expect(zonedTimeToInstant("2026-03-08", "02:30", "America/New_York")).toBe(1_772_955_000);
    // Berlin 2026-03-29 02:30 -> 03:30 CEST.
    expect(zonedTimeToInstant("2026-03-29", "02:30", "Europe/Berlin")).toBe(1_774_747_800);
    // Lord Howe shifts only 30 minutes: 02:15 -> 02:45 LHDT.
    expect(zonedTimeToInstant("2026-10-04", "02:15", "Australia/Lord_Howe")).toBe(1_791_042_300);
  });

  it("ambiguous local time resolves to the earlier occurrence", () => {
    expect(zonedTimeToInstant("2026-11-01", "01:30", "America/New_York")).toBe(1_793_511_000);
    expect(zonedTimeToInstant("2026-10-25", "02:30", "Europe/Berlin")).toBe(1_792_888_200);
    expect(zonedTimeToInstant("2026-04-05", "01:45", "Australia/Lord_Howe")).toBe(1_775_313_900);
  });

  it("rejects bad dates, times and zones", () => {
    expect(() => zonedTimeToInstant("2026-02-30", "09:00", "UTC")).toThrow(RangeError);
    expect(() => zonedTimeToInstant("2026-01-01", "25:00", "UTC")).toThrow(RangeError);
    expect(() => zonedTimeToInstant("2026-01-01", "09:00", "Mars/Olympus")).toThrow(RangeError);
  });
});

describe("validation", () => {
  it("accepts the fixture calendar", () => {
    expect(validatePayrollCalendar(berlinMonthly)).toEqual([]);
  });

  it("rejects implicit/invalid timezone, bad anchor, bad cutoff", () => {
    const errors = validatePayrollCalendar({
      ...berlinMonthly, timeZone: "local", anchorDate: "2026-02-30",
      cutoff: { businessDaysBeforePayDate: -1, time: "5pm" },
    });
    expect(errors.join(" ")).toContain("IANA");
    expect(errors.join(" ")).toContain("anchorDate");
    expect(errors.join(" ")).toContain("businessDaysBeforePayDate");
    expect(errors.join(" ")).toContain("cutoff.time");
    expect(() => periodAt({ ...berlinMonthly, timeZone: "" }, 0)).toThrow(RangeError);
  });

  it("custom frequency requires whole days; other frequencies forbid it", () => {
    expect(validatePayrollCalendar({ ...berlinMonthly, frequency: "custom" }).join(" "))
      .toContain("customPeriodDays");
    expect(validatePayrollCalendar({ ...berlinMonthly, customPeriodDays: 10 }).join(" "))
      .toContain("only allowed");
    expect(customPeriodDaysFromDays("10")).toBe(10);
    expect(() => customPeriodDaysFromDays("1.5")).toThrow(RangeError);
    expect(() => customPeriodDaysFromDays("0")).toThrow(RangeError);
  });

  it("rejects duplicate holidays and an all-weekend week", () => {
    expect(validatePayrollCalendar({
      ...berlinMonthly,
      holidays: [{ date: "2026-01-01" }, { date: "2026-01-01" }],
    }).join(" ")).toContain("duplicate holiday");
    expect(validatePayrollCalendar({ ...berlinMonthly, weekendDays: [0, 1, 2, 3, 4, 5, 6] })
      .join(" ")).toContain("every weekday");
  });

  it("a year of holidays fails closed instead of looping", () => {
    const holidays = Array.from({ length: 900 }, (_, i) => ({
      date: new Date(Date.UTC(2025, 0, 1 + i)).toISOString().slice(0, 10),
    }));
    expect(() => periodAt({ ...berlinMonthly, holidays }, 0)).toThrow(/no business day|no 2 business/);
  });

  it("custom weekend (Fri/Sat) is honoured", () => {
    const cal: PayrollCalendar = { ...berlinMonthly, weekendDays: [5, 6] };
    expect(isBusinessDay(cal, "2026-01-30")).toBe(false); // Friday
    expect(isBusinessDay(cal, "2026-02-01")).toBe(true); // Sunday is a business day
    expect(periodAt(cal, 0).payDate).toBe("2026-02-01");
  });
});

describe("draft runs from the roster", () => {
  it("full period pays exactly salaryPerPeriod; joiner pro-rates by civil days", () => {
    const period = periodAt(berlinMonthly, 0); // Jan 1..31, 31 days
    const draft = buildCalendarDraftRun(berlinMonthly, period, roster);
    expect(draft.id).toBe("calrun-berlin-monthly-0");
    expect(draft.lineItems).toHaveLength(2);
    const [full, joiner] = draft.lineItems;
    expect(full).toMatchObject({ employeeId: "emp-1", amount: 3_100_000_000n, prorated: false });
    // Joined Jan 16 -> 16 of 31 days: floor(1_550_000_000 * 16 / 31).
    expect(joiner).toMatchObject({ employeeId: "emp-2", activeDays: 16, periodDays: 31, prorated: true });
    expect(joiner!.amount).toBe(800_000_000n);
    expect(draft.skippedEmployeeIds).toEqual(["emp-3"]);
    // Totals stay per asset, never summed across assets.
    expect(draft.totalsByAsset).toEqual([
      { assetId: "asset-x", total: 3_100_000_000n },
      { assetId: "asset-y", total: 800_000_000n },
    ]);
  });

  it("regeneration is deterministic (same id, same amounts)", () => {
    const period = periodAt(berlinMonthly, 0);
    expect(buildCalendarDraftRun(berlinMonthly, period, roster))
      .toEqual(buildCalendarDraftRun(berlinMonthly, period, roster));
  });

  it("scheduled-intent params are one-shot per period", () => {
    const period = periodAt(berlinMonthly, 0);
    const draft = buildCalendarDraftRun(berlinMonthly, period, roster);
    const params = scheduledIntentParamsForDraft(draft);
    expect(params).toHaveLength(2);
    expect(params[0]).toMatchObject({
      employeeId: "emp-1", deposit: 3_100_000_000n,
      startTime: period.startInstant, endTime: period.endInstant,
      intervalSeconds: 0, occurrences: 1,
    });
    // execute_after <= start_time is required by the contract; with the
    // pay date after the period start that means execute_after = start.
    expect(params[0]!.executeAfter).toBeLessThanOrEqual(params[0]!.startTime);
    expect(params[0]!.expiresAt).toBe(period.payInstant + 7 * 86_400);
  });
});

describe("automation: generation, reminders, escalation", () => {
  const period0 = periodAt(berlinMonthly, 0);
  // Cutoff Thu Jan 29 17:00 Berlin; draft lead 3 business days -> Mon Jan 26;
  // reminders at T-2 (Tue Jan 27) and T-1 (Wed Jan 28) business days.
  const at = (date: string, time = "12:00") => zonedTimeToInstant(date, time, "Europe/Berlin");

  it("draft generation instant is cutoff minus lead business days", () => {
    expect(period0.draftGenerationInstant).toBe(at("2026-01-26", "17:00"));
  });

  it("before the lead, the run is scheduled and nothing is due", () => {
    const plan = planCalendarAutomation(berlinMonthly, { now: at("2026-01-20"), roster });
    expect(plan.periods[0]!.state).toBe("scheduled");
    expect(plan.draftsToGenerate).toEqual([]);
    expect(plan.dueEvents).toEqual([]);
    expect(plan.nextEvent?.kind).toBe("generate-draft");
  });

  it("at cutoff-minus-lead the next draft run is auto-generated", () => {
    const plan = planCalendarAutomation(berlinMonthly, { now: at("2026-01-26", "17:00"), roster });
    expect(plan.draftsToGenerate.map((d) => d.id)).toEqual(["calrun-berlin-monthly-0"]);
    expect(plan.dueEvents.map((e) => e.kind)).toEqual(["generate-draft"]);
    expect(plan.periods[0]!.state).toBe("draft");
  });

  it("reminders fire before the cutoff while unapproved", () => {
    const plan = planCalendarAutomation(berlinMonthly, {
      now: at("2026-01-28", "18:00"), roster,
      existingRuns: { 0: "draft" },
    });
    expect(plan.periods[0]!.state).toBe("awaiting-approval");
    expect(plan.dueEvents.map((e) => e.dedupeKey)).toEqual([
      "berlin-monthly:0:reminder:2",
      "berlin-monthly:0:reminder:1",
    ]);
    expect(plan.draftsToGenerate).toEqual([]);
  });

  it("missed cutoff without approval escalates; approved never does", () => {
    const after = period0.cutoffInstant + 60;
    const missed = planCalendarAutomation(berlinMonthly, {
      now: after, roster, existingRuns: { 0: "draft" },
    });
    expect(missed.periods[0]!.state).toBe("missed-cutoff");
    expect(missed.dueEvents.map((e) => e.kind)).toEqual(["escalation"]);
    expect(missed.dueEvents[0]!.message).toContain("ESCALATION");

    const approved = planCalendarAutomation(berlinMonthly, {
      now: after, roster, existingRuns: { 0: "approved" },
    });
    expect(approved.periods[0]!.state).toBe("approved");
    expect(approved.dueEvents).toEqual([]);
  });

  it("clock-skew tolerance delays escalation, not the cutoff itself", () => {
    const justAfter = period0.cutoffInstant + 120;
    expect(deriveRunState(berlinMonthly, period0, justAfter, "draft", 300))
      .toBe("awaiting-approval");
    expect(deriveRunState(berlinMonthly, period0, justAfter, "draft", 0))
      .toBe("missed-cutoff");
  });

  it("horizon covers the next period so its draft is generated ahead", () => {
    // During February, period 1 is current; with horizon 3 the planner
    // also sees March/April and generates any whose lead has arrived.
    const plan = planCalendarAutomation(berlinMonthly, {
      now: at("2026-02-25", "18:00"), roster, horizonPeriods: 3,
    });
    expect(plan.periods.map((p) => p.period.index)).toEqual([1, 2, 3]);
    // Feb cutoff: nominal pay Mar 1 (Sun), T-2 business days -> Thu
    // Feb 26 17:00; draft lead 3 -> Mon Feb 23. At Feb 25 18:00 the
    // February draft is due and its T-1 reminder has fired.
    expect(plan.periods[0]!.period.cutoffDate).toBe("2026-02-26");
    expect(plan.periods[0]!.state).toBe("awaiting-approval");
    expect(plan.draftsToGenerate.map((d) => d.periodIndex)).toEqual([1]);
  });
});

describe("ranges, storage, holiday list parsing", () => {
  it("upcomingPeriods and periodsOverlapping tile without gaps", () => {
    const upcoming = upcomingPeriods(berlinMonthly, Date.UTC(2026, 0, 15) / 1000, 3);
    expect(upcoming.map((p) => p.startDate)).toEqual(["2026-01-01", "2026-02-01", "2026-03-01"]);
    const overlapping = periodsOverlapping(berlinMonthly, "2026-01-15", "2026-03-15");
    expect(overlapping.map((p) => p.index)).toEqual([0, 1, 2]);
    expect(() => upcomingPeriods(berlinMonthly, 0, 0)).toThrow(RangeError);
  });

  it("storage round-trips and fails closed on malformed data", () => {
    const text = serializeCalendars([berlinMonthly]);
    expect(deserializeCalendars(text)).toEqual([berlinMonthly]);
    expect(deserializeCalendars("not json")).toEqual([]);
    expect(deserializeCalendars(JSON.stringify({ version: 2, calendars: [] }))).toEqual([]);
    expect(deserializeCalendars(JSON.stringify({
      version: 1, calendars: [berlinMonthly, { ...berlinMonthly, id: "bad", timeZone: "local" }],
    }))).toEqual([]);
    expect(() => serializeCalendars([berlinMonthly, berlinMonthly])).toThrow(/duplicate/);
  });

  it("holiday textarea format parses, sorts, and reports bad lines", () => {
    const parsed = parseHolidayList("2026-12-25, Christmas\n# comment\n2026-01-01\nbogus\n2026-01-01");
    expect(parsed.holidays).toEqual([
      { date: "2026-01-01" },
      { date: "2026-12-25", name: "Christmas" },
    ]);
    expect(parsed.errors).toHaveLength(2);
    expect(formatHolidayList(parsed.holidays)).toBe("2026-01-01\n2026-12-25, Christmas");
  });
});
