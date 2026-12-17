"use client";

/**
 * Payroll calendar panel (#781): operator-maintained calendars with an
 * explicit IANA timezone, submission cutoffs, holiday/weekend adjustment,
 * and automatic draft-run generation. All computation is the pure engine
 * in lib/payroll-calendar.ts; this component only edits calendar config
 * (stored locally, per wallet) and renders the plan. It never signs or
 * submits: a generated draft still goes through maker-checker approval,
 * then direct stream creation or a scheduled intent (docs/PAYROLL_CALENDAR.md).
 *
 * Dates are formatted with Intl in the viewer's locale but always in the
 * calendar's explicit zone — changing the browser timezone changes how a
 * cutoff is *displayed* nowhere: the zone shown is the calendar's, and the
 * instant itself never moves.
 */
import { useMemo, useState } from "react";
import {
  civilDateInZone,
  deleteCalendars,
  formatHolidayList,
  loadCalendars,
  parseHolidayList,
  periodsOverlapping,
  planCalendarAutomation,
  saveCalendars,
  validatePayrollCalendar,
  weekdayOf,
  addCalendarDays,
  type BusinessDayAdjustment,
  type CalendarRunApprovalState,
  type PayrollCalendar,
  type PayrollFrequency,
  type PayrollPeriod,
} from "@/lib/payroll-calendar";
import type { RosterEmployee } from "@/lib/payroll-roster";

export interface PayrollCalendarPanelProps {
  address?: string | null;
  roster?: RosterEmployee[];
  /** Unix seconds; injectable for tests. Defaults to the current time. */
  now?: number;
  /** BCP 47 locale for date display. Defaults to "en". */
  locale?: string;
  /** Recorded approval states by calendar id, then period index. */
  existingRuns?: Record<string, Record<number, CalendarRunApprovalState>>;
  /** Test/story seam: seed calendars instead of reading local storage. */
  initialCalendars?: PayrollCalendar[];
}

interface CalendarForm {
  id: string;
  name: string;
  frequency: PayrollFrequency;
  customPeriodDays: string;
  anchorDate: string;
  timeZone: string;
  cutoffDays: string;
  cutoffTime: string;
  payDateOffsetDays: string;
  payTime: string;
  adjustment: BusinessDayAdjustment;
  holidaysText: string;
  draftLeadDays: string;
}

function suggestedTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  } catch {
    return "UTC";
  }
}

function blankForm(now: number, existingIds: string[]): CalendarForm {
  const timeZone = suggestedTimeZone();
  const today = civilDateInZone(now, timeZone);
  let n = existingIds.length + 1;
  while (existingIds.includes(`payroll-${n}`)) n++;
  return {
    id: `payroll-${n}`,
    name: "",
    frequency: "monthly",
    customPeriodDays: "10",
    anchorDate: `${today.slice(0, 8)}01`,
    timeZone,
    cutoffDays: "2",
    cutoffTime: "17:00",
    payDateOffsetDays: "0",
    payTime: "09:00",
    adjustment: "preceding",
    holidaysText: "",
    draftLeadDays: "3",
  };
}

function formFromCalendar(calendar: PayrollCalendar): CalendarForm {
  return {
    id: calendar.id,
    name: calendar.name ?? "",
    frequency: calendar.frequency,
    customPeriodDays: String(calendar.customPeriodDays ?? 10),
    anchorDate: calendar.anchorDate,
    timeZone: calendar.timeZone,
    cutoffDays: String(calendar.cutoff.businessDaysBeforePayDate),
    cutoffTime: calendar.cutoff.time,
    payDateOffsetDays: String(calendar.payDateOffsetDays ?? 0),
    payTime: calendar.payTime ?? "09:00",
    adjustment: calendar.adjustment,
    holidaysText: formatHolidayList(calendar.holidays),
    draftLeadDays: String(calendar.automation?.draftLeadBusinessDays ?? 3),
  };
}

function calendarFromForm(form: CalendarForm): { calendar?: PayrollCalendar; errors: string[] } {
  const { holidays, errors: holidayErrors } = parseHolidayList(form.holidaysText);
  const calendar: PayrollCalendar = {
    id: form.id.trim(),
    ...(form.name.trim() ? { name: form.name.trim() } : {}),
    frequency: form.frequency,
    ...(form.frequency === "custom"
      ? { customPeriodDays: Number(form.customPeriodDays) }
      : {}),
    anchorDate: form.anchorDate,
    timeZone: form.timeZone.trim(),
    cutoff: { businessDaysBeforePayDate: Number(form.cutoffDays), time: form.cutoffTime },
    payDateOffsetDays: Number(form.payDateOffsetDays),
    payTime: form.payTime,
    adjustment: form.adjustment,
    holidays,
    automation: { draftLeadBusinessDays: Number(form.draftLeadDays) },
  };
  return { calendar, errors: [...holidayErrors, ...validatePayrollCalendar(calendar)] };
}

const STATE_LABEL: Record<string, string> = {
  scheduled: "Scheduled",
  draft: "Draft due",
  "awaiting-approval": "Awaiting approval",
  approved: "Approved",
  executed: "Executed",
  rejected: "Rejected",
  "missed-cutoff": "Missed cutoff — escalated",
};

export default function PayrollCalendarPanel({
  address, roster = [], now: nowProp, locale = "en", existingRuns, initialCalendars,
}: PayrollCalendarPanelProps) {
  const [now] = useState(() => nowProp ?? Math.floor(Date.now() / 1000));
  const [calendars, setCalendars] = useState<PayrollCalendar[]>(() => {
    if (initialCalendars) return initialCalendars;
    try {
      return typeof window === "undefined" ? [] : loadCalendars(window.localStorage, address);
    } catch { return []; }
  });
  const [selectedId, setSelectedId] = useState<string | null>(
    () => calendars[0]?.id ?? null);
  const [form, setForm] = useState<CalendarForm>(() =>
    calendars[0]
      ? formFromCalendar(calendars[0])
      : blankForm(now, calendars.map((c) => c.id)));
  const [message, setMessage] = useState("");
  const [formErrors, setFormErrors] = useState<string[]>([]);

  const selected = calendars.find((c) => c.id === selectedId) ?? calendars[0] ?? null;

  const plan = useMemo(() => {
    if (!selected) return null;
    try {
      return planCalendarAutomation(selected, {
        now, roster, horizonPeriods: 6,
        existingRuns: existingRuns?.[selected.id],
      });
    } catch { return null; }
  }, [selected, now, roster, existingRuns]);

  function persist(next: PayrollCalendar[]) {
    setCalendars(next);
    try {
      if (next.length === 0) deleteCalendars(window.localStorage, address);
      else saveCalendars(window.localStorage, next, address);
    } catch { /* storage unavailable: calendars still work for this session */ }
  }

  function selectCalendar(id: string) {
    const calendar = calendars.find((c) => c.id === id);
    if (!calendar) return;
    setSelectedId(id);
    setForm(formFromCalendar(calendar));
    setFormErrors([]);
    setMessage("");
  }

  function newCalendar() {
    setSelectedId(null);
    setForm(blankForm(now, calendars.map((c) => c.id)));
    setFormErrors([]);
    setMessage("New calendar: set an explicit IANA timezone (suggested from this browser, stored on the calendar) and save.");
  }

  function saveCalendar() {
    const { calendar, errors } = calendarFromForm(form);
    if (!calendar || errors.length > 0) {
      setFormErrors(errors);
      setMessage("");
      return;
    }
    const others = calendars.filter((c) => c.id !== calendar.id && c.id !== selectedId);
    if (others.some((c) => c.id === calendar.id)) {
      setFormErrors([`A calendar with id "${calendar.id}" already exists.`]);
      return;
    }
    const next = [...others, calendar].sort((a, b) => a.id.localeCompare(b.id));
    persist(next);
    setSelectedId(calendar.id);
    setFormErrors([]);
    setMessage(
      `Calendar ${calendar.id} saved locally (${calendar.frequency}, ${calendar.timeZone}). ` +
      "Cutoffs are computed in that zone regardless of this browser's timezone.");
  }

  function removeCalendar() {
    if (!selected) return;
    const next = calendars.filter((c) => c.id !== selected.id);
    persist(next);
    setSelectedId(next[0]?.id ?? null);
    setForm(next[0] ? formFromCalendar(next[0]) : blankForm(now, []));
    setMessage(`Calendar ${selected.id} deleted from this browser.`);
  }

  const set = (patch: Partial<CalendarForm>) => setForm((f) => ({ ...f, ...patch }));

  return (
    <div>
      <h3>Payroll calendar (cutoffs, holidays, run scheduling)</h3>
      <p className="muted">
        Calendars carry an explicit IANA timezone — cutoffs never follow this
        browser&apos;s zone. Draft runs are generated automatically at
        cutoff-minus-lead from the saved roster; approval and signing stay
        separate steps. Holidays are operator-maintained; no country calendar
        is built in.
      </p>

      <div className="row">
        <label>
          Calendar{" "}
          <select
            aria-label="Calendar"
            value={selected?.id ?? ""}
            onChange={(e) => selectCalendar(e.target.value)}
          >
            {calendars.length === 0 && <option value="">(none saved)</option>}
            {calendars.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name ? `${c.name} (${c.id})` : c.id} — {c.frequency}, {c.timeZone}
              </option>
            ))}
          </select>
        </label>
        <button type="button" onClick={newCalendar}>New calendar</button>
        <button type="button" onClick={removeCalendar} disabled={!selected}>
          Delete calendar
        </button>
      </div>

      <div className="row">
        <label>Id{" "}
          <input value={form.id} onChange={(e) => set({ id: e.target.value })} />
        </label>
        <label>Name{" "}
          <input value={form.name} onChange={(e) => set({ name: e.target.value })} />
        </label>
        <label>
          Frequency{" "}
          <select
            value={form.frequency}
            onChange={(e) => set({ frequency: e.target.value as PayrollFrequency })}
          >
            <option value="weekly">Weekly</option>
            <option value="biweekly">Biweekly</option>
            <option value="monthly">Monthly</option>
            <option value="custom">Custom</option>
          </select>
        </label>
        {form.frequency === "custom" && (
          <label>Period days{" "}
            <input inputMode="numeric" value={form.customPeriodDays}
              onChange={(e) => set({ customPeriodDays: e.target.value })} />
          </label>
        )}
        <label>Anchor date (period start){" "}
          <input type="date" value={form.anchorDate}
            onChange={(e) => set({ anchorDate: e.target.value })} />
        </label>
        <label>IANA timezone{" "}
          <input value={form.timeZone} onChange={(e) => set({ timeZone: e.target.value })}
            placeholder="Europe/Berlin" />
        </label>
      </div>
      <div className="row">
        <label>Cutoff: business days before pay date{" "}
          <input inputMode="numeric" value={form.cutoffDays}
            onChange={(e) => set({ cutoffDays: e.target.value })} />
        </label>
        <label>Cutoff time (calendar zone){" "}
          <input type="time" value={form.cutoffTime}
            onChange={(e) => set({ cutoffTime: e.target.value })} />
        </label>
        <label>Pay date offset days from period end{" "}
          <input inputMode="numeric" value={form.payDateOffsetDays}
            onChange={(e) => set({ payDateOffsetDays: e.target.value })} />
        </label>
        <label>Pay time{" "}
          <input type="time" value={form.payTime}
            onChange={(e) => set({ payTime: e.target.value })} />
        </label>
        <label>
          Holiday/weekend adjustment{" "}
          <select
            value={form.adjustment}
            onChange={(e) => set({ adjustment: e.target.value as BusinessDayAdjustment })}
          >
            <option value="preceding">Preceding business day</option>
            <option value="following">Following business day</option>
            <option value="none">No adjustment</option>
          </select>
        </label>
        <label>Draft lead (business days before cutoff){" "}
          <input inputMode="numeric" value={form.draftLeadDays}
            onChange={(e) => set({ draftLeadDays: e.target.value })} />
        </label>
      </div>
      <label htmlFor="payroll-holidays">
        Holidays, one per line as YYYY-MM-DD[, name] (operator-maintained)
      </label>
      <textarea id="payroll-holidays" value={form.holidaysText} rows={4}
        style={{ width: "100%" }}
        onChange={(e) => set({ holidaysText: e.target.value })}
        placeholder={"2026-12-25, Christmas\n2027-01-01, New Year"} />
      {formErrors.map((error, i) => (
        <p key={i} className="err" role="alert">{error}</p>
      ))}
      <div className="row">
        <button type="button" onClick={saveCalendar}>Save calendar</button>
      </div>
      {message && <p role="status">{message}</p>}

      {selected && plan && (
        <CalendarPlanView
          calendar={selected}
          plan={plan}
          now={now}
          locale={locale}
          rosterCount={roster.length}
        />
      )}
      {selected && !plan && (
        <p className="err" role="alert">
          Calendar {selected.id} could not be planned — check its holiday list
          for a stretch with no business day.
        </p>
      )}
    </div>
  );
}

function CalendarPlanView({
  calendar, plan, now, locale, rosterCount,
}: {
  calendar: PayrollCalendar;
  plan: ReturnType<typeof planCalendarAutomation>;
  now: number;
  locale: string;
  rosterCount: number;
}) {
  const fmtDate = (instant: number) =>
    new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeZone: calendar.timeZone })
      .format(new Date(instant * 1000));
  const fmtDateTime = (instant: number) =>
    new Intl.DateTimeFormat(locale, {
      year: "numeric", month: "short", day: "numeric",
      hour: "numeric", minute: "2-digit",
      timeZone: calendar.timeZone, timeZoneName: "short",
    }).format(new Date(instant * 1000));

  const escalations = plan.dueEvents.filter((e) => e.kind === "escalation");
  const reminders = plan.dueEvents.filter((e) => e.kind === "reminder");

  return (
    <div>
      <h4>
        {calendar.name ?? calendar.id}: upcoming periods ({calendar.timeZone})
      </h4>
      <p className="muted">
        Run states assume no approval has been recorded for this calendar yet;
        maker-checker approval happens in the approvals flow and feeds back as
        the recorded state.
      </p>
      {escalations.map((event) => (
        <p key={event.dedupeKey} className="err" role="alert">{event.message}</p>
      ))}
      {reminders.map((event) => (
        <p key={event.dedupeKey} role="status">Reminder: {event.message}</p>
      ))}
      <ul>
        {plan.periods.map(({ period, state }) => (
          <li key={period.index}>
            <strong>{fmtDate(period.startInstant)} – {fmtDate(period.endInstant - 1)}</strong>{" "}
            · cutoff {fmtDateTime(period.cutoffInstant)}
            {period.cutoffAdjusted ? " (adjusted off a non-business day)" : ""}
            {" "}· pay date {fmtDate(period.payInstant)}
            {period.payDateAdjusted && period.payDateAdjustmentReason
              ? ` (adjusted: ${period.payDateAdjustmentReason})`
              : ""}
            {period.holidaysInPeriod.length > 0
              ? ` · holidays: ${period.holidaysInPeriod
                  .map((h) => (h.name ? `${h.date} ${h.name}` : h.date)).join(", ")}`
              : ""}
            {" "}· run state: {STATE_LABEL[state] ?? state}
          </li>
        ))}
      </ul>

      <MonthView calendar={calendar} now={now} locale={locale} />

      {plan.draftsToGenerate.length > 0 && (
        <div>
          <h4>Draft runs generated from the saved roster ({rosterCount} employee(s))</h4>
          {rosterCount === 0 && (
            <p className="muted">
              No saved roster yet — import and approve a roster above and the
              draft lines will be built from it.
            </p>
          )}
          <ul>
            {plan.draftsToGenerate.map((draft) => (
              <li key={draft.id}>
                {draft.id}: {draft.lineItems.length} line(s)
                {draft.totalsByAsset.map((t) => (
                  <span key={t.assetId}>
                    {" "}· {t.assetId} total {t.total.toString()} smallest units
                  </span>
                ))}
                {draft.skippedEmployeeIds.length > 0
                  ? ` · skipped (not active this period): ${draft.skippedEmployeeIds.join(", ")}`
                  : ""}
                {" "}— draft only; maker-checker approval and signing are separate.
              </li>
            ))}
          </ul>
        </div>
      )}
      {plan.nextEvent && (
        <p className="muted">
          Next automation event: {plan.nextEvent.kind} at {fmtDateTime(plan.nextEvent.dueAt)}.
        </p>
      )}
    </div>
  );
}

/**
 * Month grid for the month containing `now` in the calendar zone, marking
 * period starts, cutoffs, pay dates, and operator holidays.
 */
function MonthView({
  calendar, now, locale,
}: { calendar: PayrollCalendar; now: number; locale: string }) {
  const today = civilDateInZone(now, calendar.timeZone);
  const monthStart = `${today.slice(0, 8)}01`;
  const nextMonth = addCalendarDays(monthStart, 32).slice(0, 8) + "01";
  const periods: PayrollPeriod[] = useMemo(() => {
    try {
      return periodsOverlapping(calendar, monthStart, nextMonth);
    } catch { return []; }
  }, [calendar, monthStart, nextMonth]);

  const marks = new Map<string, string[]>();
  const mark = (date: string, label: string) =>
    marks.set(date, [...(marks.get(date) ?? []), label]);
  for (const period of periods) {
    mark(period.startDate, "period start");
    mark(period.cutoffDate, "cutoff");
    mark(period.payDate, period.payDateAdjusted ? "pay date (adjusted)" : "pay date");
  }
  for (const holiday of calendar.holidays)
    mark(holiday.date, holiday.name ? `holiday: ${holiday.name}` : "holiday");

  const monthLabel = new Intl.DateTimeFormat(locale, {
    month: "long", year: "numeric", timeZone: calendar.timeZone,
  }).format(new Date(now * 1000));
  const weekdayLabels = Array.from({ length: 7 }, (_, i) =>
    new Intl.DateTimeFormat(locale, { weekday: "short", timeZone: "UTC" })
      .format(new Date(Date.UTC(2026, 0, 4 + i)))); // 2026-01-04 is a Sunday

  const firstWeekday = weekdayOf(monthStart);
  const daysInMonth = Number(addCalendarDays(nextMonth, -1).slice(8, 10));
  const cells: Array<string | null> = [
    ...Array.from({ length: firstWeekday }, () => null),
    ...Array.from({ length: daysInMonth }, (_, i) => addCalendarDays(monthStart, i)),
  ];

  return (
    <div>
      <h4>{monthLabel} ({calendar.timeZone})</h4>
      <table aria-label={`Payroll calendar month view, ${monthLabel}`}>
        <thead>
          <tr>{weekdayLabels.map((label) => <th key={label}>{label}</th>)}</tr>
        </thead>
        <tbody>
          {Array.from({ length: Math.ceil(cells.length / 7) }, (_, week) => (
            <tr key={week}>
              {cells.slice(week * 7, week * 7 + 7).map((date, i) => (
                <td key={i}>
                  {date && (
                    <>
                      <span>{Number(date.slice(8, 10))}</span>
                      {(marks.get(date) ?? []).map((label) => (
                        <div key={label} className="muted">{label}</div>
                      ))}
                      {date === today && <div className="muted">today</div>}
                    </>
                  )}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
