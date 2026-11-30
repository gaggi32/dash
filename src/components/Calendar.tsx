import { useState } from "react";
import { parseISODate, sameDay, toISODate } from "../lib/date";
import { ChevronLeft, ChevronRight } from "./icons";

interface Props {
  value: string | null;
  onChange: (value: string | null) => void;
}

const WEEKDAYS = ["M", "T", "W", "T", "F", "S", "S"];
const MONTHS = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];

/**
 * A compact, dependency-free month calendar. Lives entirely inside the parent
 * window (no native OS popup), so it never steals focus away from the borderless
 * quick-add window and won't trigger its hide-on-blur behaviour.
 */
export default function Calendar({ value, onChange }: Props) {
  const selected = value ? parseISODate(value) : null;
  const [cursor, setCursor] = useState<Date>(() => {
    const base = selected ?? new Date();
    return new Date(base.getFullYear(), base.getMonth(), 1);
  });

  const today = new Date();
  const year = cursor.getFullYear();
  const month = cursor.getMonth();

  const firstWeekday = (new Date(year, month, 1).getDay() + 6) % 7;
  const daysInMonth = new Date(year, month + 1, 0).getDate();

  const cells: (Date | null)[] = [];
  for (let i = 0; i < firstWeekday; i++) cells.push(null);
  for (let d = 1; d <= daysInMonth; d++) cells.push(new Date(year, month, d));

  /** The side the month shown came in from; none for the first one. */
  const [from, setFrom] = useState<"left" | "right" | undefined>();
  const shift = (delta: number) => {
    setFrom(delta > 0 ? "right" : "left");
    setCursor(new Date(year, month + delta, 1));
  };

  return (
    <div className="float select-none rounded-xl p-3 text-sm">
      <div className="mb-2 flex items-center justify-between">
        <button
          type="button"
          onClick={() => shift(-1)}
          className="flex h-7 w-7 items-center justify-center rounded-md text-[16px] text-neutral-500 transition-colors hover:bg-neutral-100 hover:text-neutral-900 dark:hover:bg-neutral-800 dark:hover:text-neutral-100"
          aria-label="Previous month"
        >
          <ChevronLeft />
        </button>
        <span key={`${year}-${month}`} className="fx-appear text-[13px] font-medium">
          {MONTHS[month]} {year}
        </span>
        <button
          type="button"
          onClick={() => shift(1)}
          className="flex h-7 w-7 items-center justify-center rounded-md text-[16px] text-neutral-500 transition-colors hover:bg-neutral-100 hover:text-neutral-900 dark:hover:bg-neutral-800 dark:hover:text-neutral-100"
          aria-label="Next month"
        >
          <ChevronRight />
        </button>
      </div>

      <div className="grid grid-cols-7 gap-0.5 text-center text-[11px] text-neutral-400">
        {WEEKDAYS.map((w, i) => (
          <div key={i} className="py-1">
            {w}
          </div>
        ))}
      </div>

      {/* Six rows whatever the month, so nothing below the days jumps. */}
      <div className="min-h-[202px] overflow-hidden">
      <div
        key={`${year}-${month}`}
        data-from={from}
        className="fx-screen grid grid-cols-7 gap-0.5"
      >
        {cells.map((date, i) => {
          if (!date) return <div key={i} />;
          const isSelected = selected && sameDay(date, selected);
          const isToday = sameDay(date, today);
          return (
            <button
              key={i}
              type="button"
              onClick={() => onChange(toISODate(date))}
              className={[
                "mx-auto flex h-8 w-8 items-center justify-center rounded-md text-[13px] transition-colors",
                isSelected
                  ? "accent font-medium"
                  : "hover:bg-neutral-100 dark:hover:bg-neutral-800",
                !isSelected && isToday
                  ? "font-medium text-neutral-900 underline decoration-2 underline-offset-4 dark:text-neutral-100"
                  : "",
              ].join(" ")}
            >
              {date.getDate()}
            </button>
          );
        })}
      </div>
      </div>

      <div className="mt-2 flex justify-between border-t border-neutral-900/[0.07] pt-2 text-xs dark:border-white/[0.07]">
        <button
          type="button"
          onClick={() => onChange(toISODate(new Date()))}
          className="rounded-md px-2.5 py-1 text-neutral-700 transition-colors hover:bg-neutral-100 dark:text-neutral-200 dark:hover:bg-neutral-800"
        >
          Today
        </button>
        <button
          type="button"
          onClick={() => onChange(null)}
          className="rounded-md px-2.5 py-1 text-neutral-500 transition-colors hover:bg-neutral-100 dark:hover:bg-neutral-800"
        >
          Clear
        </button>
      </div>
    </div>
  );
}
