import { useCallback, useEffect, useRef, useState } from "react";
import {
  AttachmentBar,
  fileIntakeProps,
  useAttachmentDraft,
} from "../components/Attachments";
import Calendar from "../components/Calendar";
import FolderPicker from "../components/FolderPicker";
import { Presence } from "../components/motion/Presence";
import { CalendarIcon, PlusIcon, NotesIcon } from "../components/icons";
import { createTask } from "../lib/db";
import { formatDue } from "../lib/date";
import type { Folder, FolderScope } from "../lib/types";

interface Props {
  folders: Folder[];
  /** The sidebar selection, which seeds the folder a new task lands in. */
  scope: FolderScope;
}

/**
 * Inline "add a task" composer for the full window, so tasks can be created
 * from home without opening the quick-add overlay. Writes go through the same
 * `createTask`, which broadcasts `tasks-changed`, so the list refreshes itself.
 */
export default function TaskComposer({ folders, scope }: Props) {
  const [title, setTitle] = useState("");
  const [due, setDue] = useState<string | null>(null);
  const [notes, setNotes] = useState("");
  const [notesOpen, setNotesOpen] = useState(false);
  const files = useAttachmentDraft();
  const [calOpen, setCalOpen] = useState(false);
  // Explicit folder choice for this one task. Null means "follow the sidebar",
  // so switching folders re-targets the composer without extra clicks.
  const [folder, setFolder] = useState<number | null>(null);
  const [folderTouched, setFolderTouched] = useState(false);
  const dateRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  const scopeFolder = typeof scope === "number" ? scope : null;
  const target = folderTouched ? folder : scopeFolder;

  // A new sidebar selection overrides a stale per-task override.
  useEffect(() => {
    setFolderTouched(false);
    setFolder(null);
  }, [scope]);

  // Close the date popover on a click outside it (the folder button included,
  // or the folder list would open behind it) / Escape.
  useEffect(() => {
    if (!calOpen) return;
    const onDoc = (e: MouseEvent) => {
      if (dateRef.current && !dateRef.current.contains(e.target as Node)) {
        setCalOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setCalOpen(false);
    };
    document.addEventListener("mousedown", onDoc);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDoc);
      document.removeEventListener("keydown", onKey);
    };
  }, [calOpen]);

  const add = useCallback(async () => {
    const t = title.trim();
    if (!t) {
      inputRef.current?.focus();
      return;
    }
    try {
      await createTask({
        title: t,
        dueDate: due,
        folderId: target,
        notes: notes.trim(),
        attachments: files.items,
      });
    } catch (err) {
      console.error("Failed to save task:", err);
      return;
    }
    setTitle("");
    setDue(null);
    setNotes("");
    setNotesOpen(false);
    files.reset(false);
    setCalOpen(false);
    inputRef.current?.focus();
  }, [title, due, target, notes, files.items, files.reset]);

  // Lifted above the task list, whose rows are layers of their own while they
  // move and would cover the popovers.
  return (
    <div className="relative z-20">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          void add();
        }}
        {...fileIntakeProps((f) => {
          setNotesOpen(true);
          void files.add(f);
        })}
        className="surface flex flex-col rounded-xl p-2 transition-colors focus-within:border-neutral-900/30 dark:focus-within:border-white/30"
      >
        <div className="flex items-center gap-1 sm:gap-2 pl-1.5">
        <PlusIcon className="shrink-0 text-[18px] text-neutral-400" />
        <input
          ref={inputRef}
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          placeholder="Add a task…"
          className="min-w-0 flex-1 bg-transparent py-1.5 text-[15px] text-neutral-900 outline-none placeholder:text-neutral-400 dark:text-neutral-50"
        />

        <FolderPicker
          folders={folders}
          value={target}
          onChange={(id) => {
            setFolder(id);
            setFolderTouched(true);
          }}
        />

        {/* The calendar hangs from its own button, not from the bottom of
            the composer, which the notes make taller. */}
        <div ref={dateRef} className="relative shrink-0">
        <button
          type="button"
          onClick={() => setCalOpen((v) => !v)}
          aria-expanded={calOpen}
          className={[
            "inline-flex shrink-0 items-center gap-1.5 rounded-md px-2.5 py-2 text-[13px]",
            due || calOpen
              ? "accent-soft"
              : "text-neutral-500 hover:bg-neutral-100 dark:text-neutral-400 dark:hover:bg-neutral-800",
          ].join(" ")}
        >
          <CalendarIcon className="text-[15px]" />
          <span className="hidden md:inline">{due ? formatDue(due) : "Date"}</span>
        </button>

        <Presence
          when={calOpen}
          motion="pop"
          className="absolute right-0 z-20 mt-2 w-[280px]"
        >
          <Calendar
            value={due}
            onChange={(v) => {
              setDue(v);
              setCalOpen(false);
              inputRef.current?.focus();
            }}
          />
        </Presence>
        </div>

        <button
          type="button"
          onClick={() => setNotesOpen((v) => !v)}
          className={[
            "inline-flex shrink-0 items-center gap-1.5 rounded-md px-2.5 py-2 text-[13px]",
            notesOpen || notes.trim() || files.items.length > 0
              ? "accent-soft"
              : "text-neutral-500 hover:bg-neutral-100 dark:text-neutral-400 dark:hover:bg-neutral-800",
          ].join(" ")}
        >
          <NotesIcon className="text-[15px]" />
          <span className="hidden md:inline">Notes</span>
        </button>

        <button
          type="submit"
          disabled={!title.trim() || files.busy}
          className="accent accent-hover inline-flex shrink-0 items-center gap-1.5 rounded-md px-3 py-2 sm:px-4 text-[13px] font-medium disabled:bg-neutral-900/[0.06] disabled:text-neutral-400 dark:disabled:bg-white/[0.07] dark:disabled:text-neutral-500"
        >
          Add
        </button>
        </div>

        <Presence when={notesOpen} motion="fold">
            <textarea
              value={notes}
              onChange={(e) => setNotes(e.target.value)}
              placeholder="Add notes..."
              className="mt-2 block w-full resize-none bg-transparent px-2.5 py-1.5 text-[14px] text-neutral-800 outline-none placeholder:text-neutral-400 dark:text-neutral-200"
              rows={3}
            />
            <AttachmentBar
              className="px-1"
              items={files.items}
              busy={files.busy}
              error={files.error}
              onFiles={(f) => void files.add(f)}
              onRemove={files.remove}
            />
        </Presence>
      </form>
    </div>
  );
}
