# Payroll calendar: cutoffs, holidays, and run scheduling (#781)

Off-chain/frontend only. No contract change, no new on-chain scheduler, and
scheduled-intent behaviour is unchanged — the calendar *plans* draft runs and
(optionally) scheduled-intent parameters; approval, signing, escrow, and
execution stay on the existing paths (maker-checker approvals, direct stream
creation, [scheduled intents](./SCHEDULED_INTENTS.md)).

Code: `frontend/lib/payroll-calendar.ts` (pure engine + automation planner),
`frontend/components/PayrollCalendarPanel.tsx` (UI, wired into
`PayrollPlanningPanel` on the home page). Amounts are `bigint` smallest token
units end to end and are never summed across assets.

## Calendar model

| Field | Meaning |
|---|---|
| `frequency` | `weekly` (7d), `biweekly` (14d), `monthly`, or `custom` (`customPeriodDays`, 1–366 whole civil days) |
| `anchorDate` | Civil date period 0 starts. Every period is derived from the anchor, so there is no drift |
| `timeZone` | **Explicit IANA zone** (e.g. `Europe/Berlin`). Required and validated via `Intl`; there is no implicit/browser-zone fallback in the engine |
| `cutoff` | `businessDaysBeforePayDate` (0–31) + local wall-clock `time` (`HH:MM`), e.g. T-2 business days at 17:00 |
| `payDateOffsetDays` | Nominal pay date = period end + this many calendar days (default 0; `-1` pays on the last day of the period) |
| `payTime` | Local pay wall-clock time (default `09:00`) |
| `adjustment` | `preceding` / `following` business day, or `none`, for pay dates (and cutoffs) landing on a weekend/holiday |
| `holidays` | Operator-maintained list of civil dates (+ optional names). **No country is hard-coded** and there is no holiday feed |
| `weekendDays` | Weekday numbers that are not business days (default Sat/Sun; e.g. `[5,6]` for Fri/Sat) |
| `automation` | `draftLeadBusinessDays` (default 3), `reminderBusinessDaysBeforeCutoff` (default `[2, 1]`) |

Multiple calendars coexist and are independent: overlapping calendars (say a
Berlin monthly and a New York biweekly) compute from their own anchor, zone,
and holiday list with no shared state. Calendars are stored locally in the
browser (`streampay.payroll-calendars.v1.<wallet>`, or `.local` before a
wallet connects), versioned, and fail closed on malformed data.

## Period engine (pure, deterministic)

`periodAt(calendar, index)`, `periodForInstant`, `upcomingPeriods`, and
`periodsOverlapping` compute, for any reference date/instant and any period
index (negative included):

- period `[startDate, endDate)` as civil dates in the calendar zone, plus the
  local-midnight instants bounding it and the actual elapsed
  `periodSeconds` (a week containing a DST transition is 601200s or 608400s,
  not 604800s);
- nominal pay date, adjusted pay date, whether/why it moved
  (`payDateAdjustmentReason`, shown in the UI), and the pay instant;
- cutoff date/instant: T − N business days at the cutoff wall-clock time,
  where T is the *nominal* pay date. Subtracting business days lands on a
  business day by construction; the remaining case (offset 0 with a
  non-business nominal pay date) is adjusted by the same rule, so **a cutoff
  on a holiday adjusts itself**;
- draft-generation instant (cutoff date − lead business days, at cutoff time);
- operator holidays falling inside the period.

Civil-date arithmetic is done on Gregorian day numbers, so it cannot be
skewed by any timezone; the zone enters only when converting civil date+time
to an instant (or back), via the platform `Intl` IANA database — no new
dependency. Custom period lengths reuse `frontend/lib/duration.ts` validation
(`customPeriodDaysFromDays`); fractional days are rejected rather than rounded.

### Timezone rules

- The calendar's stored IANA zone is the only zone used for cutoff/pay math.
  The UI may *suggest* the browser zone when a calendar is first created, but
  once saved, **changing the browser timezone (or travelling) does not move
  any cutoff** — this is pinned by a test that mutates `process.env.TZ`.
- A reference instant is judged in the calendar zone: 2026-01-31T23:30Z is
  already the February period in Berlin and still January in UTC.
- **Changing a calendar's zone mid-period** re-derives every instant from the
  civil dates in the new zone (periods, cutoffs, and pay dates keep their
  civil dates; their instants shift). Already-generated draft ids are
  unchanged (they key on calendar id + period index), but operators should
  treat a zone change like a schedule change: re-check the next cutoff before
  approving anything generated under the old zone. The engine deliberately
  does not version calendars; the stored config is the current truth.

### DST, month-end, leap years

- **DST gap** (nonexistent local time, e.g. 02:30 on spring-forward day):
  shifts forward by the gap (→ 03:30 local; 30 minutes for
  `Australia/Lord_Howe`). **DST fold** (ambiguous local time): resolves to
  the earlier occurrence. Both policies are fixture-tested for
  `America/New_York`, `Europe/Berlin`, and `Australia/Lord_Howe`.
- **Month-end anchor**: a monthly anchor on the 31st clamps to Feb 28 and
  returns to Mar 31 — the anchor day is remembered, the clamped day never
  becomes the new anchor. Periods always tile (`end[i] == start[i+1]`).
- **Leap years**: Jan 31 2024 → Feb 29 → Mar 31; Feb 29 + 12 months → Feb 28.
- A holiday list with no business day within 370 days of a walk fails closed
  with an error instead of looping.

The fixture table in `frontend/lib/payroll-calendar.spec.ts` pins
period/cutoff/pay instants (unix seconds, computed independently with Python
`zoneinfo`) across DST spring/fall, month-end clamp, leap year, holiday and
weekend adjustment (preceding and following), cutoff-on-holiday, custom
periods, and three explicit zones for the same civil cutoff.

## Automation: draft generation, reminders, escalation

`planCalendarAutomation(calendar, { now, roster, existingRuns, horizonPeriods })`
is pure — `now` is caller-supplied, never read from a clock — so a browser
tab, an indexer job, or a keeper all produce the same plan. It considers the
current period plus the next `horizonPeriods - 1` (default 3; the UI uses 6),
so the next period's draft is generated ahead of its cutoff.

- **Draft generation**: at cutoff-minus-lead, a period with no recorded run
  yields a draft built from the roster/templates (`buildCalendarDraftRun`).
  Draft ids are deterministic (`calrun-<calendarId>-<periodIndex>`), so
  regeneration is idempotent. An employee active for the whole period is paid
  exactly `salaryPerPeriod`; joiners/leavers pro-rate by civil days, floored,
  remainder kept by the employer (same never-round-up rule as the roster).
  Employees with no overlap are listed as skipped, never silently dropped.
  There is no background daemon in the browser: generation happens when the
  panel (or any caller of the planner) runs, and the plan's `nextEvent`
  tells a scheduler when to wake up.
- **Reminders**: fire at cutoff − N business days (default T-2 and T-1) while
  the run is unapproved and before the cutoff, each with a stable dedupe key
  (`<calendarId>:<periodIndex>:reminder:<N>`) so pollers do not refire.
- **Escalation**: once the cutoff passes without approval the run state is
  `missed-cutoff` and an escalation event fires naming the pay date at risk.
  Approved/executed/rejected runs never escalate. Past the cutoff, reminders
  are superseded by the escalation.
- **Run states**: `scheduled → draft → awaiting-approval → approved /
  executed / rejected`, or `missed-cutoff`. Approval state is an input
  (`existingRuns`, fed from the maker-checker flow); the calendar does not
  track approvals itself.

### Clock skew

Cutoff instants are exact; `now` is only as good as the caller's clock. A
client clock running fast could escalate early, so the planner accepts
`clockSkewToleranceSeconds`: escalation fires only once
`now > cutoff + tolerance`. Prefer a server/ledger-derived `now` for
escalation decisions (see `frontend/lib/clock-skew.ts` for the existing
clock vocabulary); the tolerance is a guard rail, not a substitute. The
cutoff itself never moves with skew — only the escalation *notification*
waits.

## Scheduled-intent integration (on-chain vs off-chain)

What is off-chain: the calendar, period/cutoff computation, draft generation,
reminders, and escalation. What is on-chain: nothing new. An approved draft
can be executed exactly as today — direct stream creation at signing time, or
pre-authorized [scheduled intents](./SCHEDULED_INTENTS.md) that a keeper
materializes later. `scheduledIntentParamsForDraft` maps a draft to intent
parameters:

- **One-shot intents per period** (`interval = 0`, `occurrences = 1`),
  deliberately: a recurring intent has a fixed `interval`, but monthly/custom
  period lengths and holiday-adjusted pay dates are not fixed, so a recurring
  intent would drift off the calendar. (Weekly/biweekly *could* use a fixed
  interval, but one-shot-per-period keeps one code path and lets each
  period's roster/amounts change.)
- Stream window = the payroll period `[startInstant, endInstant)`;
  deposit = the line amount (bigint smallest units).
- `execute_after` is clamped to the window start because the contract
  requires `execute_after <= start_time`. A keeper executing at the pay
  instant creates a stream whose window has partly elapsed; the contract's
  catch-up semantics already handle that (accrued value immediately
  claimable, window never shifted).
- `expires_at` = pay instant + grace (default 7 days, via `duration.ts`), so
  an unexecuted intent can be reclaimed instead of escrowing forever.

Scheduling still needs the sender's signature and up-front escrow of
`(deposit + fee) × occurrences`; the calendar cannot authorize or fund
anything by itself, and existing scheduled-intent behaviour is untouched.

## UI

`PayrollCalendarPanel` (inside the payroll planning area) provides: calendar
create/edit/delete with frequency, anchor, explicit IANA timezone, cutoff
offset/time, pay offset/time, adjustment rule, draft lead, and the operator
holiday list; an upcoming-periods list showing period bounds, cutoff instant,
pay date with its adjustment reason, holidays in period, and run state; a
month grid marking period starts, cutoffs, pay dates, and holidays; due
reminders/escalations; and auto-generated draft runs with per-asset totals.
Dates render via `Intl` in the viewer's locale (the existing locale is passed
from the page) but always in the calendar's zone, which is named on screen.

## Out of scope

Holiday feeds / country calendars, tax, an on-chain scheduler, and
attendance/time-tracking. Approval tracking remains with the maker-checker
flow; this feature consumes its outcome as `existingRuns`.
