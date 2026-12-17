// @vitest-environment jsdom

import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import PayrollCalendarPanel from "./PayrollCalendarPanel";
import {
  calendarStorageKey,
  zonedTimeToInstant,
  type PayrollCalendar,
} from "@/lib/payroll-calendar";
import type { RosterEmployee } from "@/lib/payroll-roster";

const calendar: PayrollCalendar = {
  id: "berlin-monthly",
  name: "Berlin monthly",
  frequency: "monthly",
  anchorDate: "2026-12-01",
  timeZone: "Europe/Berlin",
  cutoff: { businessDaysBeforePayDate: 2, time: "17:00" },
  adjustment: "preceding",
  holidays: [
    { date: "2026-12-25", name: "Christmas" },
    { date: "2026-12-31", name: "Office closed" },
    { date: "2027-01-01", name: "New Year" },
  ],
};

const roster: RosterEmployee[] = [{
  id: "emp-1", payoutAddress: "G".padEnd(56, "A"), assetId: "asset-x",
  salaryPerPeriod: 3_100_000_000n, periodSeconds: 2_592_000,
  startDate: "2025-06-01", status: "active",
}];

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  window.localStorage.clear();
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

function render(props: Partial<Parameters<typeof PayrollCalendarPanel>[0]> = {}) {
  act(() => {
    root.render(
      <PayrollCalendarPanel
        initialCalendars={[calendar]}
        roster={roster}
        // Dec 28 2026, 12:00 Berlin: draft lead (Dec 24) passed, cutoff
        // Dec 29 17:00 ahead, T-1 reminder not yet fired.
        now={zonedTimeToInstant("2026-12-28", "12:00", "Europe/Berlin")}
        locale="en"
        {...props}
      />,
    );
  });
}

function button(label: string): HTMLButtonElement {
  const found = [...container.querySelectorAll("button")]
    .find((candidate) => candidate.textContent === label);
  if (!found) throw new Error(`No button labelled ${label}`);
  return found;
}

function setInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(
    window.HTMLInputElement.prototype, "value")?.set;
  act(() => {
    setter?.call(input, value);
    input.dispatchEvent(new window.Event("input", { bubbles: true }));
  });
}

describe("PayrollCalendarPanel", () => {
  it("shows periods, cutoff, holiday-adjusted pay date and run state", () => {
    render();
    const text = container.textContent ?? "";
    expect(text).toContain("Berlin monthly: upcoming periods (Europe/Berlin)");
    // Nominal pay Jan 1 2027 is a holiday (and Dec 31 too): pay date
    // moves preceding to Dec 30, with the reason visible.
    expect(text).toContain("pay date Dec 30, 2026");
    expect(text).toContain("2027-01-01 is a holiday (New Year); moved preceding to 2026-12-30");
    expect(text).toContain("cutoff Dec 29, 2026");
    expect(text).toContain("run state: Awaiting approval");
    expect(text).toContain("holidays: 2026-12-25 Christmas, 2026-12-31 Office closed");
  });

  it("month view marks period start, cutoff, pay date and holidays", () => {
    render();
    const table = container.querySelector("table");
    expect(table?.getAttribute("aria-label")).toContain("December 2026");
    const text = table?.textContent ?? "";
    expect(text).toContain("period start");
    expect(text).toContain("cutoff");
    expect(text).toContain("holiday: Christmas");
    expect(text).toContain("today");
  });

  it("auto-generated draft run from the roster is shown with per-asset totals", () => {
    render();
    const text = container.textContent ?? "";
    expect(text).toContain("calrun-berlin-monthly-0: 1 line(s)");
    expect(text).toContain("asset-x total 3100000000 smallest units");
    expect(text).toContain("draft only; maker-checker approval and signing are separate");
  });

  it("missed cutoff without approval escalates visibly", () => {
    render({ now: zonedTimeToInstant("2026-12-30", "12:00", "Europe/Berlin") });
    const text = container.textContent ?? "";
    expect(text).toContain("ESCALATION");
    expect(text).toContain("run state: Missed cutoff — escalated");
  });

  it("approved run does not escalate after the cutoff", () => {
    render({
      now: zonedTimeToInstant("2026-12-30", "12:00", "Europe/Berlin"),
      existingRuns: { "berlin-monthly": { 0: "approved" } },
    });
    const text = container.textContent ?? "";
    expect(text).not.toContain("ESCALATION");
    expect(text).toContain("run state: Approved");
  });

  it("dates render in the viewer's locale but the calendar's zone", () => {
    render({ locale: "de" });
    const text = container.textContent ?? "";
    expect(text).toContain("30.12.2026"); // German date format, Berlin zone
    expect(text).toContain("Europe/Berlin");
  });

  it("saving persists the calendar locally under the wallet scope", () => {
    render({ address: "G".padEnd(56, "W") });
    act(() => button("Save calendar").click());
    const stored = window.localStorage.getItem(calendarStorageKey("G".padEnd(56, "W")));
    expect(stored).toContain("berlin-monthly");
    expect(stored).toContain("Europe/Berlin");
    expect(container.textContent).toContain("saved locally");
  });

  it("an invalid IANA timezone is rejected, not silently replaced", () => {
    render();
    const tzInput = [...container.querySelectorAll("input")]
      .find((input) => input.value === "Europe/Berlin");
    if (!tzInput) throw new Error("timezone input not found");
    setInputValue(tzInput, "local");
    act(() => button("Save calendar").click());
    expect(container.textContent).toContain("explicit IANA zone");
    expect(window.localStorage.getItem(calendarStorageKey(null))).toBeNull();
  });

  it("two calendars can be switched between independently", () => {
    const other: PayrollCalendar = {
      id: "ny-weekly", frequency: "weekly", anchorDate: "2026-12-28",
      timeZone: "America/New_York",
      cutoff: { businessDaysBeforePayDate: 1, time: "12:00" },
      adjustment: "following", holidays: [],
    };
    render({ initialCalendars: [calendar, other] });
    const select = container.querySelector<HTMLSelectElement>('select[aria-label="Calendar"]');
    if (!select) throw new Error("calendar select not found");
    act(() => {
      select.value = "ny-weekly";
      select.dispatchEvent(new window.Event("change", { bubbles: true }));
    });
    expect(container.textContent).toContain("ny-weekly: upcoming periods (America/New_York)");
  });
});
