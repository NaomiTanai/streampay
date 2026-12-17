/**
 * Payroll calendar: cutoffs, holidays, and run scheduling (issue #781).
 *
 * Off-chain / frontend only — no contract change and no parallel scheduler.
 * A calendar is a pure, deterministic description of *when* payroll periods
 * run; the actual movement of funds still goes through the existing paths
 * (maker-checker approval of a draft run, then either direct stream creation
 * or a pre-authorized scheduled intent — see docs/PAYROLL_CALENDAR.md and
 * docs/SCHEDULED_INTENTS.md). This module only computes dates/instants and
 * draft-run *plans*; it never signs, submits, or escrows anything.
 *
 * Time model — read this before touching the math:
 *
 *  - Every calendar carries an explicit IANA `timeZone`. All civil dates
 *    (period boundaries, holidays, cutoff wall-clock time, pay date) are
 *    interpreted in that zone and nowhere else. The browser's zone is never
 *    consulted for cutoff math, so an operator travelling (or a browser
 *    timezone change) cannot move a cutoff. The UI may *suggest* the
 *    browser zone when a calendar is first created, but the stored string
 *    is the calendar's zone from then on.
 *  - Periods are half-open civil-date intervals [startDate, endDate) in the
 *    calendar zone. `anchorDate` is the start date of period 0; period n
 *    (any integer, negative included) is derived from the anchor with no
 *    drift: a monthly anchor on the 31st clamps to Feb 28/29 and returns to
 *    Mar 31 (the anchor day is remembered, never the clamped day).
 *  - Instants are unix seconds. A civil date+time in the calendar zone is
 *    converted with `Intl` (the platform IANA database — no new dependency).
 *    DST policy: a nonexistent local time (spring-forward gap) shifts
 *    forward by the gap; an ambiguous local time (fall-back fold) resolves
 *    to its first (earlier) occurrence. Both are pinned by fixtures.
 *  - The nominal pay date is `endDate + payDateOffsetDays` (0 = the day the
 *    period ends, -1 = the last day of the period). If it falls on a
 *    weekend day or an operator-listed holiday it moves per `adjustment`
 *    (preceding/following business day, or stays with "none").
 *  - The submission cutoff is T - `cutoff.businessDaysBeforePayDate`
 *    business days at `cutoff.time` local, where T is the *nominal* pay
 *    date. Subtracting business days lands on a business day by
 *    construction; the one case that can still land on a holiday/weekend
 *    (offset 0 with a non-business nominal pay date) is adjusted by the
 *    same `adjustment` rule, so a cutoff on a holiday adjusts itself.
 *  - Holidays are an operator-maintained list of civil dates. There is no
 *    hard-coded country calendar and no holiday feed (out of scope).
 *  - Amounts are bigint smallest token units, never summed across assets.
 *
 * Automation is also pure: {@link planCalendarAutomation} takes `now` from
 * the caller (never reads a clock) and returns the draft runs that should
 * exist, the reminders that are due, and the escalations for cutoffs that
 * passed without approval. A browser tab, an indexer job, or a keeper can
 * all run the same function; draft ids are deterministic, so regenerating
 * is idempotent. Clock skew: pass `clockSkewToleranceSeconds` to avoid
 * escalating on a client clock that runs slightly fast — escalation fires
 * only once `now > cutoff + tolerance` (see docs/PAYROLL_CALENDAR.md).
 */

import { durationSecondsFromDays } from "./duration";
import type { RosterEmployee } from "./payroll-roster";

export type PayrollFrequency = "weekly" | "biweekly" | "monthly" | "custom";

/** How a pay date / cutoff that lands on a non-business day moves. */
export type BusinessDayAdjustment = "preceding" | "following" | "none";

export interface PayrollHoliday {
  /** Civil date in the calendar zone, YYYY-MM-DD. */
  date: string;
  name?: string;
}

export interface PayrollCalendar {
  id: string;
  name?: string;
  frequency: PayrollFrequency;
  /** Required iff frequency is "custom": whole days per period, 1..366. */
  customPeriodDays?: number;
  /** Civil date (calendar zone) on which period 0 starts, YYYY-MM-DD. */
  anchorDate: string;
  /** Explicit IANA zone, e.g. "Europe/Berlin". Never the browser zone. */
  timeZone: string;
  cutoff: {
    /** Business days before the nominal pay date, 0..31. */
    businessDaysBeforePayDate: number;
    /** Local wall-clock cutoff time, "HH:MM" (24h), e.g. "17:00". */
    time: string;
  };
  /** Nominal pay date = period endDate + this many calendar days. Default 0. */
  payDateOffsetDays?: number;
  /** Local wall-clock pay time, "HH:MM". Default "09:00". */
  payTime?: string;
  adjustment: BusinessDayAdjustment;
  /** Operator-maintained; no country is hard-coded. */
  holidays: PayrollHoliday[];
  /** Weekday numbers (0=Sunday..6=Saturday) that are not business days. Default [0,6]. */
  weekendDays?: number[];
  automation?: {
    /** Draft run is generated this many business days before the cutoff date. Default 3. */
    draftLeadBusinessDays?: number;
    /** Reminders fire this many business days before the cutoff date. Default [2, 1]. */
    reminderBusinessDaysBeforeCutoff?: number[];
  };
}

export const DEFAULT_PAY_DATE_OFFSET_DAYS = 0;
export const DEFAULT_PAY_TIME = "09:00";
export const DEFAULT_WEEKEND_DAYS: readonly number[] = [0, 6];
export const DEFAULT_DRAFT_LEAD_BUSINESS_DAYS = 3;
export const DEFAULT_REMINDER_BUSINESS_DAYS: readonly number[] = [2, 1];

/** Adjustment / business-day walks never search further than this. */
const MAX_BUSINESS_DAY_WALK = 370;

// --- Civil dates -----------------------------------------------------------
// A civil date is a YYYY-MM-DD string. All arithmetic is done on the
// proleptic Gregorian calendar via UTC day numbers, so it cannot be skewed
// by any timezone; the zone only enters when a civil date+time is turned
// into an instant (or an instant into a civil date).

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;
const DAY_MS = 86_400_000;

export function isCivilDate(value: string): boolean {
  if (!DATE_RE.test(value)) return false;
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

function parseCivil(date: string): { year: number; month: number; day: number } {
  return {
    year: Number(date.slice(0, 4)),
    month: Number(date.slice(5, 7)),
    day: Number(date.slice(8, 10)),
  };
}

function formatCivil(year: number, month: number, day: number): string {
  const p = (n: number, w: number) => String(n).padStart(w, "0");
  return `${p(year, 4)}-${p(month, 2)}-${p(day, 2)}`;
}

function dayNumber(date: string): number {
  const { year, month, day } = parseCivil(date);
  return Math.round(Date.UTC(year, month - 1, day) / DAY_MS);
}

function dateFromDayNumber(n: number): string {
  return new Date(n * DAY_MS).toISOString().slice(0, 10);
}

export function addCalendarDays(date: string, days: number): string {
  return dateFromDayNumber(dayNumber(date) + days);
}

/** Whole days from `from` to `to` (negative when `to` is earlier). */
export function diffCalendarDays(from: string, to: string): number {
  return dayNumber(to) - dayNumber(from);
}

/** 0=Sunday .. 6=Saturday, for a civil date. */
export function weekdayOf(date: string): number {
  return new Date(dayNumber(date) * DAY_MS).getUTCDay();
}

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

/**
 * Adds whole months keeping the anchor day, clamped to the target month's
 * length: 2026-01-31 + 1 month = 2026-02-28, + 2 months = 2026-03-31.
 * Callers always add from the anchor (never from a clamped result), so the
 * clamp does not drift. Leap years fall out of the Gregorian calendar:
 * 2024-01-31 + 1 = 2024-02-29.
 */
export function addMonthsClamped(date: string, months: number): string {
  const { year, month, day } = parseCivil(date);
  const total = year * 12 + (month - 1) + months;
  const y = Math.floor(total / 12);
  const m = total - y * 12 + 1;
  return formatCivil(y, m, Math.min(day, daysInMonth(y, m)));
}

// --- IANA zone conversion (Intl only) --------------------------------------

const formatterCache = new Map<string, Intl.DateTimeFormat>();

function zoneFormatter(timeZone: string): Intl.DateTimeFormat {
  let fmt = formatterCache.get(timeZone);
  if (!fmt) {
    // Throws RangeError for a non-IANA zone — that is the validation.
    fmt = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric", month: "2-digit", day: "2-digit",
      hour: "2-digit", minute: "2-digit", second: "2-digit",
    });
    formatterCache.set(timeZone, fmt);
  }
  return fmt;
}

export function isValidTimeZone(timeZone: string): boolean {
  if (!timeZone || typeof timeZone !== "string") return false;
  try {
    zoneFormatter(timeZone);
    return true;
  } catch {
    return false;
  }
}

interface ZonedParts { date: string; hour: number; minute: number; second: number }

function zonedParts(instantSeconds: number, timeZone: string): ZonedParts {
  const parts = zoneFormatter(timeZone).formatToParts(new Date(instantSeconds * 1000));
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  return {
    date: formatCivil(get("year"), get("month"), get("day")),
    hour: get("hour") % 24,
    minute: get("minute"),
    second: get("second"),
  };
}

/** Civil date of an instant in the given zone. */
export function civilDateInZone(instantSeconds: number, timeZone: string): string {
  return zonedParts(instantSeconds, timeZone).date;
}

/** Offset (local - UTC) in seconds of the zone at an instant. */
function zoneOffsetSeconds(instantSeconds: number, timeZone: string): number {
  const p = zonedParts(instantSeconds, timeZone);
  const asUtc = dayNumber(p.date) * 86_400 + p.hour * 3600 + p.minute * 60 + p.second;
  return asUtc - instantSeconds;
}

/**
 * Instant (unix seconds) of a civil date + "HH:MM" wall-clock time in an
 * explicit IANA zone. Deterministic and independent of the host/browser
 * zone. DST gap: shifts forward by the gap (02:30 on a spring-forward day
 * becomes 03:30 local). DST fold: the earlier of the two occurrences.
 */
export function zonedTimeToInstant(date: string, time: string, timeZone: string): number {
  if (!isCivilDate(date)) throw new RangeError(`invalid civil date "${date}"`);
  const match = TIME_RE.exec(time);
  if (!match) throw new RangeError(`invalid wall-clock time "${time}" (want HH:MM)`);
  const wanted = dayNumber(date) * 86_400 + Number(match[1]) * 3600 + Number(match[2]) * 60;
  // Candidate instants from the offsets in effect around the wanted time.
  // Sampling ±36h covers every real zone offset and both sides of a DST
  // transition; a candidate is exact iff it formats back to the wanted
  // wall-clock time.
  const candidates = new Set<number>();
  for (const probe of [wanted - 129_600, wanted - 43_200, wanted, wanted + 43_200, wanted + 129_600]) {
    candidates.add(wanted - zoneOffsetSeconds(probe, timeZone));
  }
  const exact: number[] = [];
  let shiftedForward: number | null = null;
  for (const candidate of candidates) {
    const p = zonedParts(candidate, timeZone);
    const local = dayNumber(p.date) * 86_400 + p.hour * 3600 + p.minute * 60 + p.second;
    if (local === wanted) exact.push(candidate);
    else if (local > wanted && (shiftedForward === null || candidate < shiftedForward)) {
      shiftedForward = candidate; // gap: earliest instant past the wanted time
    }
  }
  if (exact.length > 0) return Math.min(...exact); // fold: earlier occurrence
  if (shiftedForward !== null) return shiftedForward;
  throw new RangeError(`cannot resolve ${date} ${time} in ${timeZone}`);
}

// --- Validation ------------------------------------------------------------

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

/** Returns human-readable problems; empty means the calendar is usable. */
export function validatePayrollCalendar(calendar: PayrollCalendar): string[] {
  const errors: string[] = [];
  if (!calendar || typeof calendar !== "object") return ["calendar must be an object"];
  if (!ID_RE.test(calendar.id ?? "")) errors.push("id must be 1-64 chars of letters, digits, . _ -");
  if (!["weekly", "biweekly", "monthly", "custom"].includes(calendar.frequency))
    errors.push(`frequency must be weekly, biweekly, monthly or custom, got "${calendar.frequency}"`);
  if (calendar.frequency === "custom") {
    const days = calendar.customPeriodDays;
    if (!Number.isSafeInteger(days) || (days as number) < 1 || (days as number) > 366)
      errors.push("custom frequency needs customPeriodDays as a whole number of days, 1..366");
  } else if (calendar.customPeriodDays !== undefined) {
    errors.push("customPeriodDays is only allowed with frequency \"custom\"");
  }
  if (!isCivilDate(calendar.anchorDate ?? ""))
    errors.push("anchorDate must be a real date as YYYY-MM-DD");
  if (!isValidTimeZone(calendar.timeZone ?? ""))
    errors.push(`timeZone must be an explicit IANA zone (e.g. "Europe/Berlin"), got "${calendar.timeZone}"`);
  const cutoffDays = calendar.cutoff?.businessDaysBeforePayDate;
  if (!Number.isSafeInteger(cutoffDays) || (cutoffDays as number) < 0 || (cutoffDays as number) > 31)
    errors.push("cutoff.businessDaysBeforePayDate must be a whole number, 0..31");
  if (!TIME_RE.test(calendar.cutoff?.time ?? ""))
    errors.push("cutoff.time must be HH:MM (24h)");
  const offset = calendar.payDateOffsetDays ?? DEFAULT_PAY_DATE_OFFSET_DAYS;
  if (!Number.isSafeInteger(offset) || offset < -62 || offset > 62)
    errors.push("payDateOffsetDays must be a whole number, -62..62");
  if (!TIME_RE.test(calendar.payTime ?? DEFAULT_PAY_TIME))
    errors.push("payTime must be HH:MM (24h)");
  if (!["preceding", "following", "none"].includes(calendar.adjustment))
    errors.push("adjustment must be preceding, following or none");
  if (!Array.isArray(calendar.holidays)) errors.push("holidays must be a list (possibly empty)");
  else {
    const seen = new Set<string>();
    for (const holiday of calendar.holidays) {
      if (!isCivilDate(holiday?.date ?? ""))
        errors.push(`holiday date must be a real date as YYYY-MM-DD, got "${holiday?.date}"`);
      else if (seen.has(holiday.date)) errors.push(`duplicate holiday ${holiday.date}`);
      seen.add(holiday?.date);
    }
  }
  const weekend = calendar.weekendDays ?? DEFAULT_WEEKEND_DAYS;
  if (!Array.isArray(weekend) || weekend.some((d) => !Number.isSafeInteger(d) || d < 0 || d > 6))
    errors.push("weekendDays must be weekday numbers 0..6");
  else if (new Set(weekend).size >= 7)
    errors.push("weekendDays cannot cover every weekday — no business day would remain");
  const lead = calendar.automation?.draftLeadBusinessDays ?? DEFAULT_DRAFT_LEAD_BUSINESS_DAYS;
  if (!Number.isSafeInteger(lead) || lead < 0 || lead > 31)
    errors.push("automation.draftLeadBusinessDays must be a whole number, 0..31");
  const reminders = calendar.automation?.reminderBusinessDaysBeforeCutoff ?? DEFAULT_REMINDER_BUSINESS_DAYS;
  if (!Array.isArray(reminders) ||
      reminders.some((d) => !Number.isSafeInteger(d) || d < 0 || d > 31))
    errors.push("automation.reminderBusinessDaysBeforeCutoff must be whole numbers, 0..31");
  return errors;
}

function assertValid(calendar: PayrollCalendar): void {
  const errors = validatePayrollCalendar(calendar);
  if (errors.length > 0)
    throw new RangeError(`invalid payroll calendar "${calendar?.id}": ${errors.join("; ")}`);
}

/**
 * Builds a custom-period length from a decimal-days string, reusing
 * lib/duration.ts validation (positive, bounded). The calendar engine works
 * in whole civil days, so a fractional day is rejected here rather than
 * silently rounded.
 */
export function customPeriodDaysFromDays(value: string): number {
  const seconds = durationSecondsFromDays(value); // throws RangeError on bad input
  if (seconds % 86_400n !== 0n)
    throw new RangeError("custom payroll period must be a whole number of days");
  const days = Number(seconds / 86_400n);
  if (days < 1 || days > 366) throw new RangeError("custom payroll period must be 1..366 days");
  return days;
}

// --- Business days ---------------------------------------------------------

function holidaySet(calendar: PayrollCalendar): Set<string> {
  return new Set(calendar.holidays.map((h) => h.date));
}

export function isBusinessDay(calendar: PayrollCalendar, date: string): boolean {
  return isBusinessDayWith(calendar, holidaySet(calendar), date);
}

function isBusinessDayWith(calendar: PayrollCalendar, holidays: Set<string>, date: string): boolean {
  const weekend = calendar.weekendDays ?? DEFAULT_WEEKEND_DAYS;
  return !weekend.includes(weekdayOf(date)) && !holidays.has(date);
}

/**
 * Moves a civil date to a business day per the calendar's adjustment rule.
 * "none" returns the date unchanged. Throws if no business day exists
 * within a year (e.g. an operator listed a year of holidays) rather than
 * looping forever.
 */
export function adjustToBusinessDay(calendar: PayrollCalendar, date: string): string {
  assertValid(calendar);
  return adjustWith(calendar, holidaySet(calendar), date);
}

function adjustWith(calendar: PayrollCalendar, holidays: Set<string>, date: string): string {
  if (calendar.adjustment === "none" || isBusinessDayWith(calendar, holidays, date)) return date;
  const step = calendar.adjustment === "preceding" ? -1 : 1;
  let cursor = date;
  for (let i = 0; i < MAX_BUSINESS_DAY_WALK; i++) {
    cursor = addCalendarDays(cursor, step);
    if (isBusinessDayWith(calendar, holidays, cursor)) return cursor;
  }
  throw new RangeError(
    `no business day within ${MAX_BUSINESS_DAY_WALK} days ${step < 0 ? "before" : "after"} ${date} ` +
    `on calendar "${calendar.id}" — check the holiday list`);
}

/**
 * The civil date `count` business days before `date` (the start date itself
 * is not counted). Count 0 returns `date` unchanged, even if it is not a
 * business day — callers that need a business day adjust afterwards.
 */
export function subtractBusinessDays(calendar: PayrollCalendar, date: string, count: number): string {
  assertValid(calendar);
  return subtractBusinessDaysWith(calendar, holidaySet(calendar), date, count);
}

function subtractBusinessDaysWith(
  calendar: PayrollCalendar, holidays: Set<string>, date: string, count: number,
): string {
  if (!Number.isSafeInteger(count) || count < 0)
    throw new RangeError("business-day count must be a non-negative whole number");
  let cursor = date;
  let remaining = count;
  let walked = 0;
  while (remaining > 0) {
    cursor = addCalendarDays(cursor, -1);
    if (++walked > MAX_BUSINESS_DAY_WALK)
      throw new RangeError(
        `no ${count} business days within ${MAX_BUSINESS_DAY_WALK} days before ${date} ` +
        `on calendar "${calendar.id}" — check the holiday list`);
    if (isBusinessDayWith(calendar, holidays, cursor)) remaining--;
  }
  return cursor;
}

// --- Period engine ---------------------------------------------------------

export interface PayrollPeriod {
  calendarId: string;
  /** Period number relative to the anchor (anchor period = 0, may be negative). */
  index: number;
  /** Civil dates in the calendar zone; [startDate, endDate) half-open. */
  startDate: string;
  endDate: string;
  /** Last civil day inside the period (endDate - 1). */
  lastDate: string;
  /** Local midnights bounding the period, unix seconds. */
  startInstant: number;
  endInstant: number;
  /** Actual elapsed seconds (23/25h days across DST make this vary). */
  periodSeconds: bigint;
  /** Unadjusted pay date: endDate + payDateOffsetDays. */
  nominalPayDate: string;
  /** Pay date after weekend/holiday adjustment (== nominal when unadjusted). */
  payDate: string;
  payDateAdjusted: boolean;
  /** Why the pay date moved, when it did. */
  payDateAdjustmentReason?: string;
  /** payDate at payTime in the calendar zone, unix seconds. */
  payInstant: number;
  /** Cutoff civil date (business-day offset, then holiday adjustment). */
  cutoffDate: string;
  /** True when the raw cutoff date was a non-business day and moved. */
  cutoffAdjusted: boolean;
  /** cutoffDate at cutoff.time in the calendar zone, unix seconds. */
  cutoffInstant: number;
  /** Draft generation instant: cutoff date minus the lead, at cutoff time. */
  draftGenerationInstant: number;
  /** Holidays (operator list) falling inside [startDate, endDate). */
  holidaysInPeriod: PayrollHoliday[];
}

function periodStartDate(calendar: PayrollCalendar, index: number): string {
  switch (calendar.frequency) {
    case "weekly": return addCalendarDays(calendar.anchorDate, index * 7);
    case "biweekly": return addCalendarDays(calendar.anchorDate, index * 14);
    case "custom": return addCalendarDays(calendar.anchorDate, index * (calendar.customPeriodDays as number));
    case "monthly": return addMonthsClamped(calendar.anchorDate, index);
  }
}

function nonBusinessReason(calendar: PayrollCalendar, date: string): string {
  const holiday = calendar.holidays.find((h) => h.date === date);
  if (holiday) return holiday.name ? `holiday (${holiday.name})` : "holiday";
  return "weekend";
}

/** The full period/cutoff/pay-date computation for one period index. Pure. */
export function periodAt(calendar: PayrollCalendar, index: number): PayrollPeriod {
  assertValid(calendar);
  if (!Number.isSafeInteger(index)) throw new RangeError("period index must be a whole number");
  const holidays = holidaySet(calendar);
  const startDate = periodStartDate(calendar, index);
  const endDate = periodStartDate(calendar, index + 1);
  const startInstant = zonedTimeToInstant(startDate, "00:00", calendar.timeZone);
  const endInstant = zonedTimeToInstant(endDate, "00:00", calendar.timeZone);

  const nominalPayDate = addCalendarDays(
    endDate, calendar.payDateOffsetDays ?? DEFAULT_PAY_DATE_OFFSET_DAYS);
  const payDate = adjustWith(calendar, holidays, nominalPayDate);
  const payDateAdjusted = payDate !== nominalPayDate;

  const rawCutoffDate = subtractBusinessDaysWith(
    calendar, holidays, nominalPayDate, calendar.cutoff.businessDaysBeforePayDate);
  const cutoffDate = adjustWith(calendar, holidays, rawCutoffDate);
  const cutoffInstant = zonedTimeToInstant(cutoffDate, calendar.cutoff.time, calendar.timeZone);

  const lead = calendar.automation?.draftLeadBusinessDays ?? DEFAULT_DRAFT_LEAD_BUSINESS_DAYS;
  const draftDate = adjustWith(
    calendar, holidays, subtractBusinessDaysWith(calendar, holidays, cutoffDate, lead));

  return {
    calendarId: calendar.id,
    index,
    startDate,
    endDate,
    lastDate: addCalendarDays(endDate, -1),
    startInstant,
    endInstant,
    periodSeconds: BigInt(endInstant - startInstant),
    nominalPayDate,
    payDate,
    payDateAdjusted,
    ...(payDateAdjusted
      ? { payDateAdjustmentReason:
          `${nominalPayDate} is a ${nonBusinessReason(calendar, nominalPayDate)}; ` +
          `moved ${calendar.adjustment} to ${payDate}` }
      : {}),
    payInstant: zonedTimeToInstant(payDate, calendar.payTime ?? DEFAULT_PAY_TIME, calendar.timeZone),
    cutoffDate,
    cutoffAdjusted: cutoffDate !== rawCutoffDate,
    cutoffInstant,
    draftGenerationInstant: zonedTimeToInstant(draftDate, calendar.cutoff.time, calendar.timeZone),
    holidaysInPeriod: calendar.holidays
      .filter((h) => h.date >= startDate && h.date < endDate)
      .sort((a, b) => a.date.localeCompare(b.date)),
  };
}

/**
 * Index of the period containing a civil date. Exact for every frequency:
 * the estimate from the anchor is corrected by at most a couple of steps
 * (monthly clamping), never by iterating from the anchor.
 */
export function periodIndexForDate(calendar: PayrollCalendar, date: string): number {
  assertValid(calendar);
  if (!isCivilDate(date)) throw new RangeError(`invalid civil date "${date}"`);
  let index: number;
  if (calendar.frequency === "monthly") {
    const anchor = parseCivil(calendar.anchorDate);
    const ref = parseCivil(date);
    index = (ref.year - anchor.year) * 12 + (ref.month - anchor.month);
  } else {
    const length = calendar.frequency === "weekly" ? 7
      : calendar.frequency === "biweekly" ? 14
      : (calendar.customPeriodDays as number);
    index = Math.floor(diffCalendarDays(calendar.anchorDate, date) / length);
  }
  while (date < periodStartDate(calendar, index)) index--;
  while (date >= periodStartDate(calendar, index + 1)) index++;
  return index;
}

/** Period containing a reference instant, judged in the calendar zone. */
export function periodForInstant(calendar: PayrollCalendar, instantSeconds: number): PayrollPeriod {
  assertValid(calendar);
  const date = civilDateInZone(instantSeconds, calendar.timeZone);
  return periodAt(calendar, periodIndexForDate(calendar, date));
}

/** `count` consecutive periods starting with the one containing `reference`. */
export function upcomingPeriods(
  calendar: PayrollCalendar, referenceInstant: number, count: number,
): PayrollPeriod[] {
  if (!Number.isSafeInteger(count) || count < 1 || count > 120)
    throw new RangeError("count must be a whole number, 1..120");
  const first = periodForInstant(calendar, referenceInstant).index;
  return Array.from({ length: count }, (_, i) => periodAt(calendar, first + i));
}

/** Periods overlapping a civil-date range [from, to), for month views. */
export function periodsOverlapping(
  calendar: PayrollCalendar, fromDate: string, toDate: string,
): PayrollPeriod[] {
  assertValid(calendar);
  if (!isCivilDate(fromDate) || !isCivilDate(toDate) || toDate <= fromDate)
    throw new RangeError("range must be YYYY-MM-DD dates with toDate after fromDate");
  const periods: PayrollPeriod[] = [];
  let index = periodIndexForDate(calendar, fromDate);
  while (periodStartDate(calendar, index) < toDate) {
    periods.push(periodAt(calendar, index));
    index++;
    if (periods.length > 400) throw new RangeError("range covers too many periods (max 400)");
  }
  return periods;
}

// --- Draft runs from the roster -------------------------------------------

export interface CalendarDraftLineItem {
  employeeId: string;
  payoutAddress: string;
  assetId: string;
  /** Smallest units for this period (pro-rated for partial overlap). */
  amount: bigint;
  /** Civil days of the period the employee is active for. */
  activeDays: number;
  periodDays: number;
  prorated: boolean;
}

export interface CalendarDraftRun {
  /** Deterministic: same calendar + period, same id (idempotent regeneration). */
  id: string;
  calendarId: string;
  periodIndex: number;
  period: PayrollPeriod;
  status: "draft";
  lineItems: CalendarDraftLineItem[];
  /** Per-asset totals; amounts in different assets are never summed. */
  totalsByAsset: { assetId: string; total: bigint }[];
  /** Employees skipped because they are not active in this period. */
  skippedEmployeeIds: string[];
}

/**
 * Builds the draft run for one period from roster/templates. An employee
 * active for the whole period is paid exactly `salaryPerPeriod`; a partial
 * overlap (joiner/leaver) pro-rates by civil days, floored, remainder kept
 * by the employer — the same never-round-up rule as payroll-roster.ts.
 * Ended employees whose endDate is inside the period still get their
 * pro-rated line; employees with no overlap are listed as skipped.
 */
export function buildCalendarDraftRun(
  calendar: PayrollCalendar, period: PayrollPeriod, roster: RosterEmployee[],
): CalendarDraftRun {
  assertValid(calendar);
  if (period.calendarId !== calendar.id)
    throw new RangeError(`period belongs to calendar "${period.calendarId}", not "${calendar.id}"`);
  const periodDays = diffCalendarDays(period.startDate, period.endDate);
  const lineItems: CalendarDraftLineItem[] = [];
  const skippedEmployeeIds: string[] = [];
  for (const employee of roster) {
    const from = employee.startDate > period.startDate ? employee.startDate : period.startDate;
    const activeUntil = employee.endDate ? addCalendarDays(employee.endDate, 1) : period.endDate;
    const to = activeUntil < period.endDate ? activeUntil : period.endDate;
    const activeDays = diffCalendarDays(from, to);
    if (activeDays <= 0) {
      skippedEmployeeIds.push(employee.id);
      continue;
    }
    const amount = activeDays >= periodDays
      ? employee.salaryPerPeriod
      : (employee.salaryPerPeriod * BigInt(activeDays)) / BigInt(periodDays);
    lineItems.push({
      employeeId: employee.id,
      payoutAddress: employee.payoutAddress,
      assetId: employee.assetId,
      amount,
      activeDays,
      periodDays,
      prorated: activeDays < periodDays,
    });
  }
  const totals = new Map<string, bigint>();
  for (const line of lineItems)
    totals.set(line.assetId, (totals.get(line.assetId) ?? 0n) + line.amount);
  return {
    id: `calrun-${calendar.id}-${period.index}`,
    calendarId: calendar.id,
    periodIndex: period.index,
    period,
    status: "draft",
    lineItems,
    totalsByAsset: [...totals].map(([assetId, total]) => ({ assetId, total }))
      .sort((a, b) => a.assetId.localeCompare(b.assetId)),
    skippedEmployeeIds,
  };
}

// --- Scheduled-intent integration (plan only, nothing is submitted) --------

export interface ScheduledIntentParams {
  employeeId: string;
  recipient: string;
  /** Token contract / asset id from the roster line. */
  token: string;
  /** Escrowed deposit, smallest units. */
  deposit: bigint;
  /** Stream window [startTime, endTime), unix seconds: the payroll period. */
  startTime: number;
  endTime: number;
  /** Earliest keeper execution: at or before the stream window opens. */
  executeAfter: number;
  /** After this, an unexecuted intent can be reclaimed. */
  expiresAt: number;
  /** Always 0/1: one intent per period (see docs — monthly lengths vary). */
  intervalSeconds: 0;
  occurrences: 1;
}

/**
 * Maps an approved draft run to scheduled-intent parameters
 * (docs/SCHEDULED_INTENTS.md). One-shot intents per period, deliberately:
 * a recurring intent has a fixed `interval`, but monthly/custom periods and
 * holiday-adjusted pay dates do not have a fixed length, so a recurring
 * intent would drift off the calendar. The stream window is the payroll
 * period itself; `execute_after` is clamped to the window start because
 * the contract requires `execute_after <= start_time` — a keeper executing
 * at the pay instant creates a stream whose window has (partly) elapsed,
 * which the contract's catch-up semantics already handle: accrued value is
 * immediately claimable, never shifted. This only *plans* parameters;
 * scheduling still needs the sender's signature and escrow, and existing
 * scheduled-intent behaviour is unchanged.
 */
export function scheduledIntentParamsForDraft(
  draft: CalendarDraftRun,
  opts: { expiryGraceDays?: string } = {},
): ScheduledIntentParams[] {
  const graceSeconds = Number(durationSecondsFromDays(opts.expiryGraceDays ?? "7"));
  const { period } = draft;
  return draft.lineItems.map((line) => ({
    employeeId: line.employeeId,
    recipient: line.payoutAddress,
    token: line.assetId,
    deposit: line.amount,
    startTime: period.startInstant,
    endTime: period.endInstant,
    executeAfter: Math.min(period.payInstant, period.startInstant),
    expiresAt: period.payInstant + graceSeconds,
    intervalSeconds: 0,
    occurrences: 1,
  }));
}

// --- Automation: draft generation, reminders, escalation -------------------

/** Approval state of an existing run, as known to the caller. */
export type CalendarRunApprovalState =
  | "draft"       // generated, not yet approved
  | "approved"    // maker-checker approved (or not required)
  | "executed"    // streams/intents submitted
  | "rejected";

export type CalendarRunDisplayState =
  | "scheduled"        // draft generation instant not reached
  | "draft"            // draft exists / is due, cutoff ahead
  | "awaiting-approval"// reminder window: cutoff near, still unapproved
  | "approved"
  | "executed"
  | "rejected"
  | "missed-cutoff";   // cutoff passed without approval: escalated

export interface CalendarAutomationEvent {
  kind: "generate-draft" | "reminder" | "escalation";
  calendarId: string;
  periodIndex: number;
  /** Instant the event fires, unix seconds. */
  dueAt: number;
  /** Stable dedupe key so a poller does not refire the same event. */
  dedupeKey: string;
  message: string;
}

export interface CalendarAutomationPlan {
  /** Periods considered, with their derived display state. */
  periods: { period: PayrollPeriod; state: CalendarRunDisplayState }[];
  /** Draft runs that should exist now (generation instant reached, none recorded). */
  draftsToGenerate: CalendarDraftRun[];
  /** Events due at or before `now` (reminders not yet past cutoff, escalations). */
  dueEvents: CalendarAutomationEvent[];
  /** Next future event, if any, so a UI/keeper knows when to wake up. */
  nextEvent: CalendarAutomationEvent | null;
}

function reminderInstant(
  calendar: PayrollCalendar, holidays: Set<string>, period: PayrollPeriod, days: number,
): number {
  const date = adjustWith(
    calendar, holidays, subtractBusinessDaysWith(calendar, holidays, period.cutoffDate, days));
  return zonedTimeToInstant(date, calendar.cutoff.time, calendar.timeZone);
}

export function deriveRunState(
  calendar: PayrollCalendar,
  period: PayrollPeriod,
  now: number,
  approval: CalendarRunApprovalState | undefined,
  clockSkewToleranceSeconds = 0,
): CalendarRunDisplayState {
  if (approval === "executed") return "executed";
  if (approval === "approved") return "approved";
  if (approval === "rejected") return "rejected";
  if (now > period.cutoffInstant + clockSkewToleranceSeconds) return "missed-cutoff";
  if (now < period.draftGenerationInstant && approval === undefined) return "scheduled";
  const reminders = calendar.automation?.reminderBusinessDaysBeforeCutoff
    ?? DEFAULT_REMINDER_BUSINESS_DAYS;
  if (reminders.length > 0) {
    const holidays = holidaySet(calendar);
    const earliest = Math.min(
      ...reminders.map((days) => reminderInstant(calendar, holidays, period, days)));
    if (now >= earliest) return "awaiting-approval";
  }
  return "draft";
}

/**
 * The automation planner. Pure: same inputs, same plan. Considers the
 * period containing `now` plus `horizonPeriods - 1` following periods
 * (default 3), so the *next* period's draft is generated ahead of its
 * cutoff even while the current period is still running.
 *
 * - Draft generation: a period whose generation instant (cutoff minus
 *   lead) has been reached and which has no recorded run yields a draft
 *   built from `roster`.
 * - Reminders: fire at cutoff-minus-N-business-days while unapproved and
 *   before the cutoff; past the cutoff they are superseded by escalation.
 * - Escalation: cutoff passed (beyond the skew tolerance) without
 *   approval. Approved/executed runs never escalate.
 */
export function planCalendarAutomation(
  calendar: PayrollCalendar,
  opts: {
    now: number;
    roster: RosterEmployee[];
    /** Recorded runs by period index; absence means "not generated yet". */
    existingRuns?: ReadonlyMap<number, CalendarRunApprovalState> | Record<number, CalendarRunApprovalState>;
    horizonPeriods?: number;
    clockSkewToleranceSeconds?: number;
  },
): CalendarAutomationPlan {
  assertValid(calendar);
  const horizon = opts.horizonPeriods ?? 3;
  if (!Number.isSafeInteger(horizon) || horizon < 1 || horizon > 24)
    throw new RangeError("horizonPeriods must be a whole number, 1..24");
  const skew = opts.clockSkewToleranceSeconds ?? 0;
  if (!Number.isSafeInteger(skew) || skew < 0)
    throw new RangeError("clockSkewToleranceSeconds must be a non-negative whole number");
  const existing = opts.existingRuns instanceof Map
    ? opts.existingRuns
    : new Map(Object.entries(opts.existingRuns ?? {}).map(([k, v]) => [Number(k), v]));
  const holidays = holidaySet(calendar);
  const reminderDays = [...new Set(
    calendar.automation?.reminderBusinessDaysBeforeCutoff ?? DEFAULT_REMINDER_BUSINESS_DAYS,
  )].sort((a, b) => b - a);

  const periods = upcomingPeriods(calendar, opts.now, horizon);
  const planPeriods: CalendarAutomationPlan["periods"] = [];
  const draftsToGenerate: CalendarDraftRun[] = [];
  const dueEvents: CalendarAutomationEvent[] = [];
  const futureEvents: CalendarAutomationEvent[] = [];

  for (const period of periods) {
    const approval = existing.get(period.index);
    const state = deriveRunState(calendar, period, opts.now, approval, skew);
    planPeriods.push({ period, state });
    const settled = approval === "approved" || approval === "executed" || approval === "rejected";

    if (approval === undefined) {
      const event: CalendarAutomationEvent = {
        kind: "generate-draft",
        calendarId: calendar.id,
        periodIndex: period.index,
        dueAt: period.draftGenerationInstant,
        dedupeKey: `${calendar.id}:${period.index}:generate-draft`,
        message: `Draft payroll run for period ${period.startDate} to ${period.lastDate} ` +
          `(${calendar.id}) is due for generation; cutoff ${period.cutoffDate} ` +
          `${calendar.cutoff.time} ${calendar.timeZone}.`,
      };
      if (opts.now >= period.draftGenerationInstant) {
        draftsToGenerate.push(buildCalendarDraftRun(calendar, period, opts.roster));
        dueEvents.push(event);
      } else {
        futureEvents.push(event);
      }
    }

    if (settled) continue;

    if (state === "missed-cutoff") {
      dueEvents.push({
        kind: "escalation",
        calendarId: calendar.id,
        periodIndex: period.index,
        dueAt: period.cutoffInstant,
        dedupeKey: `${calendar.id}:${period.index}:escalation`,
        message: `ESCALATION: cutoff ${period.cutoffDate} ${calendar.cutoff.time} ${calendar.timeZone} ` +
          `for period ${period.startDate} to ${period.lastDate} (${calendar.id}) passed without approval; ` +
          `pay date ${period.payDate} is at risk.`,
      });
      continue;
    }

    for (const days of reminderDays) {
      const dueAt = reminderInstant(calendar, holidays, period, days);
      const event: CalendarAutomationEvent = {
        kind: "reminder",
        calendarId: calendar.id,
        periodIndex: period.index,
        dueAt,
        dedupeKey: `${calendar.id}:${period.index}:reminder:${days}`,
        message: `Payroll cutoff ${period.cutoffDate} ${calendar.cutoff.time} ${calendar.timeZone} ` +
          `for period ${period.startDate} to ${period.lastDate} (${calendar.id}) is in ` +
          `${days} business day(s); the draft run still needs approval.`,
      };
      if (opts.now >= dueAt && opts.now <= period.cutoffInstant + skew) dueEvents.push(event);
      else if (opts.now < dueAt) futureEvents.push(event);
    }
  }

  const byDue = (a: CalendarAutomationEvent, b: CalendarAutomationEvent) =>
    a.dueAt - b.dueAt || a.dedupeKey.localeCompare(b.dedupeKey);
  dueEvents.sort(byDue);
  futureEvents.sort(byDue);
  return {
    periods: planPeriods,
    draftsToGenerate,
    dueEvents,
    nextEvent: futureEvents[0] ?? null,
  };
}

// --- Local-only storage ----------------------------------------------------
// Calendars are operator configuration (no payout addresses, no amounts),
// stored in this browser like the roster. Scoped per wallet when one is
// connected so two operators sharing a browser do not see each other's
// calendars; the "local" scope covers pre-connect planning.

export const CALENDAR_STORAGE_KEY = "streampay.payroll-calendars.v1";

export function calendarStorageKey(walletAddress: string | null | undefined): string {
  const wallet = walletAddress?.trim();
  return `${CALENDAR_STORAGE_KEY}.${wallet ? wallet : "local"}`;
}

export interface CalendarStorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export function serializeCalendars(calendars: PayrollCalendar[]): string {
  for (const calendar of calendars) assertValid(calendar);
  const ids = new Set<string>();
  for (const calendar of calendars) {
    if (ids.has(calendar.id)) throw new RangeError(`duplicate calendar id "${calendar.id}"`);
    ids.add(calendar.id);
  }
  return JSON.stringify({ version: 1, calendars });
}

/** Fail-closed: malformed or invalid stored data yields no calendars. */
export function deserializeCalendars(text: string): PayrollCalendar[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return [];
  }
  if (!parsed || typeof parsed !== "object") return [];
  const { version, calendars } = parsed as { version?: unknown; calendars?: unknown };
  if (version !== 1 || !Array.isArray(calendars)) return [];
  const valid = calendars.filter(
    (c): c is PayrollCalendar => validatePayrollCalendar(c as PayrollCalendar).length === 0);
  // Any invalid entry poisons the set: surface nothing rather than a
  // silently truncated calendar list an operator might act on.
  return valid.length === calendars.length ? valid : [];
}

export function saveCalendars(
  storage: CalendarStorageLike, calendars: PayrollCalendar[],
  walletAddress?: string | null,
): void {
  storage.setItem(calendarStorageKey(walletAddress), serializeCalendars(calendars));
}

export function loadCalendars(
  storage: CalendarStorageLike, walletAddress?: string | null,
): PayrollCalendar[] {
  const text = storage.getItem(calendarStorageKey(walletAddress));
  return text ? deserializeCalendars(text) : [];
}

export function deleteCalendars(
  storage: CalendarStorageLike, walletAddress?: string | null,
): void {
  storage.removeItem(calendarStorageKey(walletAddress));
}

/** Parses the operator holiday textarea format: one `YYYY-MM-DD[, name]` per line. */
export function parseHolidayList(text: string): { holidays: PayrollHoliday[]; errors: string[] } {
  const holidays: PayrollHoliday[] = [];
  const errors: string[] = [];
  const seen = new Set<string>();
  text.split(/\r?\n/).forEach((raw, i) => {
    const line = raw.trim();
    if (!line || line.startsWith("#")) return;
    const [datePart, ...nameParts] = line.split(",");
    const date = (datePart ?? "").trim();
    if (!isCivilDate(date)) {
      errors.push(`Line ${i + 1}: "${date}" is not a real date as YYYY-MM-DD.`);
      return;
    }
    if (seen.has(date)) {
      errors.push(`Line ${i + 1}: duplicate holiday ${date}.`);
      return;
    }
    seen.add(date);
    const name = nameParts.join(",").trim();
    holidays.push(name ? { date, name } : { date });
  });
  holidays.sort((a, b) => a.date.localeCompare(b.date));
  return { holidays, errors };
}

export function formatHolidayList(holidays: PayrollHoliday[]): string {
  return [...holidays]
    .sort((a, b) => a.date.localeCompare(b.date))
    .map((h) => (h.name ? `${h.date}, ${h.name}` : h.date))
    .join("\n");
}
