import { useEffect, useRef, useState } from "react";
import Calendar from "../components/Calendar";
import { FolderSelect, folderLabel } from "../components/FolderPicker";
import { Presence } from "../components/motion/Presence";
import {
  CalendarIcon,
  CheckIcon,
  FolderIcon,
  NotesIcon,
  PaperclipIcon,
  TrashIcon,
} from "../components/icons";
import { formatDue, isOverdue } from "../lib/date";
import type { Folder, Task } from "../lib/types";

interface Props {
  task: Task;
  folders: Folder[];
  /** True while the list is in multi-select mode — swaps the row's click target to selection. */
  selectable: boolean;
  selected: boolean;
  onSelectToggle: (e: React.MouseEvent) => void;
  onToggle: (completed: boolean) => void;
  onSave: (fields: {
    title: string;
    dueDate: string | null;
    folderId: number | null;
  }) => void;
  onDelete: () => void;
  /** True while this task's notes are open in the sidebar. */
  notesOpen: boolean;
  onToggleNotes: () => void;
}

/** How long a click on the circle may show before the list agrees with it. */
const TICK_MAX_MS = 1500;

/** Which inline panel the editor has open below its controls, if any. */
type Panel = "date" | "folder" | null;

export default function TaskRow({
  task,
  folders,
  selectable,
  selected,
  onSelectToggle,
  onToggle,
  onSave,
  onDelete,
  notesOpen,
  onToggleNotes,
}: Props) {
  const [editing, setEditing] = useState(false);
  const [title, setTitle] = useState(task.title);
  const [due, setDue] = useState<string | null>(task.dueDate);
  const [folder, setFolder] = useState<number | null>(task.folderId);
  // Panels render inline rather than as popovers: the task list scrolls, and an
  // overlay would be clipped for rows near its bottom edge.
  const [panel, setPanel] = useState<Panel>(null);

  // What the circle was just clicked to, until the list says the same: the
  // tick shows at once, and stays on the copy of the row that leaves.
  const [ticked, setTicked] = useState<boolean | null>(null);
  const done = ticked ?? task.completed;
  useEffect(() => {
    if (ticked === null) return;
    const t = setTimeout(() => setTicked(null), TICK_MAX_MS);
    return () => clearTimeout(t);
  }, [ticked]);

  const beginEdit = () => {
    setTitle(task.title);
    setDue(task.dueDate);
    setFolder(task.folderId);
    setEditing(true);
  };

  const commit = () => {
    const t = title.trim();
    if (!t) return;
    onSave({ title: t, dueDate: due, folderId: folder });
    setEditing(false);
    setPanel(null);
  };

  const cancel = () => {
    setEditing(false);
    setPanel(null);
  };

  // Escape leaves edit mode from anywhere in the window, not just while the
  // title input holds focus — clicking the date button (or anywhere outside the
  // row) used to strand the row in edit mode with no keyboard way out. An open
  // panel swallows the first Escape so it can close on its own.
  useEffect(() => {
    if (!editing) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      if (panel) setPanel(null);
      else cancel();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [editing, panel]);

  // A press anywhere else cancels the edit, except in the notes drawer (opened
  // from this editor, its notes save on their own) or on a scrollbar.
  const rowRef = useRef<HTMLLIElement>(null);
  useEffect(() => {
    if (!editing) return;
    const onDown = (e: PointerEvent) => {
      const target = e.target as HTMLElement;
      if (rowRef.current?.contains(target)) return;
      if (target.closest?.("[data-keeps-edit]")) return;
      if (e.offsetX >= target.clientWidth && target.clientWidth < target.offsetWidth) return;
      cancel();
    };
    document.addEventListener("pointerdown", onDown);
    return () => document.removeEventListener("pointerdown", onDown);
  }, [editing]);

  const toggle = (next: Panel) => setPanel((p) => (p === next ? null : next));

  // First non-blank line, shown as a one-line preview under the title.
  const notePreview = task.notes.trim().split("\n", 1)[0];

  if (editing) {
    return (
      <li
        ref={rowRef}
        data-flip={task.id}
        className="surface rounded-xl border-neutral-900/25 p-3.5 dark:border-white/25"
      >
        <div className="fx-appear">
        <input
          value={title}
          autoFocus
          onChange={(e) => setTitle(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") commit();
          }}
          className="w-full rounded-lg border border-neutral-900/10 bg-transparent px-3 py-2 outline-none transition-colors focus:border-neutral-900/30 dark:border-white/10 dark:focus:border-white/30"
        />
        <div className="mt-2.5 flex flex-wrap items-center gap-2 text-sm">
          <button
            type="button"
            onClick={() => toggle("date")}
            aria-expanded={panel === "date"}
            className={[
              "inline-flex items-center gap-1.5 rounded-md px-2.5 py-1.5 text-[13px]",
              due || panel === "date"
                ? "accent-soft"
                : "text-neutral-500 hover:bg-neutral-100 dark:text-neutral-400 dark:hover:bg-neutral-800",
            ].join(" ")}
          >
            <CalendarIcon className="text-[15px]" />
            {due ? formatDue(due) : "No date"}
          </button>

          <button
            type="button"
            onClick={() => toggle("folder")}
            aria-expanded={panel === "folder"}
            className={[
              "inline-flex max-w-[160px] items-center gap-1.5 rounded-md px-2.5 py-1.5 text-[13px]",
              folder !== null || panel === "folder"
                ? "accent-soft"
                : "text-neutral-500 hover:bg-neutral-100 dark:text-neutral-400 dark:hover:bg-neutral-800",
            ].join(" ")}
          >
            <FolderIcon className="shrink-0 text-[15px]" />
            <span className="truncate">{folderLabel(folders, folder)}</span>
          </button>

          {/* Notes save on their own as they're typed, so this opens the
              sidebar without touching the pending title/date/folder edit. */}
          <button
            type="button"
            onClick={onToggleNotes}
            className={[
              "inline-flex items-center gap-1.5 rounded-md px-2.5 py-1.5 text-[13px]",
              notePreview || notesOpen
                ? "accent-soft"
                : "text-neutral-500 hover:bg-neutral-100 dark:text-neutral-400 dark:hover:bg-neutral-800",
            ].join(" ")}
          >
            <NotesIcon className="text-[15px]" />
            {notePreview ? "Notes" : "Add notes"}
          </button>

          <div className="ml-auto flex gap-2">
            <button
              type="button"
              onClick={cancel}
              className="rounded-md px-3 py-1.5 text-[13px] text-neutral-500 hover:bg-neutral-100 dark:hover:bg-neutral-800"
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={commit}
              className="accent accent-hover rounded-md px-4 py-1.5 text-[13px] font-medium transition-colors"
            >
              Save
            </button>
          </div>
        </div>

        <Presence when={panel} motion="fold">
          {(open) => (
            <div className="max-w-[280px] pt-2.5">
              {open === "date" ? (
                <Calendar
                  value={due}
                  onChange={(v) => {
                    setDue(v);
                    setPanel(null);
                  }}
                />
              ) : (
                <FolderSelect
                  folders={folders}
                  value={folder}
                  onChange={(id) => {
                    setFolder(id);
                    setPanel(null);
                  }}
                />
              )}
            </div>
          )}
        </Presence>
        </div>
      </li>
    );
  }

  const overdue = !done && isOverdue(task.dueDate);
  const folderName =
    task.folderId === null
      ? null
      : (folders.find((f) => f.id === task.folderId)?.name ?? null);

  return (
    <li
      data-flip={task.id}
      className={[
        "surface group flex items-center gap-3 rounded-xl px-3.5 py-3 transition-colors",
        notesOpen
          ? "border-neutral-900/25 dark:border-white/25"
          : "hover:border-neutral-900/20 dark:hover:border-white/20",
      ].join(" ")}
    >
      {selectable && (
        <button
          type="button"
          onClick={onSelectToggle}
          title={selected ? "Deselect" : "Select"}
          className={[
            "fx-land flex h-5 w-5 shrink-0 items-center justify-center rounded-md border",
            selected
              ? "accent border-transparent"
              : "border-neutral-300 text-transparent hover:border-neutral-500 dark:border-neutral-600 dark:hover:border-neutral-400",
          ].join(" ")}
        >
          <CheckIcon className="text-[13px]" strokeWidth={2.5} />
        </button>
      )}

      <button
        type="button"
        onClick={() => {
          setTicked(!done);
          onToggle(!done);
        }}
        data-ticked={ticked ?? undefined}
        title={done ? "Mark active" : "Mark done"}
        className={[
          "flex h-5 w-5 shrink-0 items-center justify-center rounded-full border",
          done
            ? "accent border-transparent"
            : "border-neutral-300 text-transparent hover:border-neutral-500 dark:border-neutral-600 dark:hover:border-neutral-400",
        ].join(" ")}
      >
        {/* Drawn here for its pathLength, so the stroke can draw itself. */}
        <svg
          aria-hidden
          viewBox="0 0 24 24"
          className="tick h-[13px] w-[13px]"
          fill="none"
          stroke="currentColor"
          strokeWidth="2.5"
          strokeLinecap="round"
          strokeLinejoin="round"
        >
          <path pathLength={1} d="m5 12.5 4.5 4.5L19 7.5" />
        </svg>
      </button>

      <button
        type="button"
        onClick={(e) => (selectable ? onSelectToggle(e) : beginEdit())}
        className="no-press min-w-0 flex-1 text-left"
        title={selectable ? "Click to select" : "Click to edit"}
      >
        <span
          className={[
            "block truncate text-[15px] transition-colors",
            done
              ? "text-neutral-400 dark:text-neutral-500"
              : "text-neutral-900 dark:text-neutral-100",
          ].join(" ")}
        >
          <span className={`strike${done ? " is-done" : ""}`}>{task.title}</span>
        </span>
        {(task.dueDate || folderName || notePreview || task.attachments.length > 0) && (
          <span className="mt-0.5 flex items-center gap-2.5 text-xs">
            {task.dueDate && (
              <span
                className={[
                  "inline-flex items-center gap-1",
                  overdue
                    ? "text-red-600 dark:text-red-400"
                    : "text-neutral-400 dark:text-neutral-500",
                ].join(" ")}
              >
                <CalendarIcon className="text-[12px]" />
                {formatDue(task.dueDate)}
                {overdue && " · overdue"}
              </span>
            )}
            {folderName && (
              <span className="inline-flex min-w-0 items-center gap-1 text-neutral-400 dark:text-neutral-500">
                <FolderIcon className="shrink-0 text-[12px]" />
                <span className="truncate">{folderName}</span>
              </span>
            )}
            {notePreview && (
              <span className="inline-flex min-w-0 items-center gap-1 text-neutral-400 dark:text-neutral-500">
                <NotesIcon className="shrink-0 text-[12px]" />
                <span className="truncate">{notePreview}</span>
              </span>
            )}
            {task.attachments.length > 0 && (
              <span className="inline-flex shrink-0 items-center gap-1 text-neutral-400 dark:text-neutral-500">
                <PaperclipIcon className="text-[12px]" />
                {task.attachments.length}
              </span>
            )}
          </span>
        )}
      </button>

      <div className="flex shrink-0 items-center gap-0.5">
        <button
          type="button"
          onClick={onToggleNotes}
          title={notesOpen ? "Close notes" : notePreview ? "Open notes" : "Add notes"}
          aria-pressed={notesOpen}
          className={[
            "rounded-md p-2 transition-colors",
            notesOpen
              ? "accent-soft"
              : "text-neutral-400 opacity-0 hover:bg-neutral-100 hover:text-neutral-900 focus:opacity-100 group-hover:opacity-100 dark:hover:bg-neutral-800 dark:hover:text-neutral-100",
          ].join(" ")}
        >
          <NotesIcon className="text-[16px]" />
        </button>

        <button
          type="button"
          onClick={onDelete}
          title="Delete task"
          className="rounded-md p-2 text-neutral-400 opacity-0 transition-colors hover:bg-neutral-100 hover:text-red-600 focus:opacity-100 group-hover:opacity-100 dark:hover:bg-neutral-800 dark:hover:text-red-400"
        >
          <TrashIcon className="text-[16px]" />
        </button>
      </div>
    </li>
  );
}
