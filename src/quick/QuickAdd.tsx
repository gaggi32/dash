import { useCallback, useEffect, useRef, useState, type CSSProperties } from "react";
import { invoke } from "@tauri-apps/api/core";
import { useCardFit } from "../components/motion/useCardFit";
import { usePopPhase } from "../components/motion/usePopPhase";
import {
  AttachmentBar,
  fileIntakeProps,
  useAttachmentDraft,
} from "../components/Attachments";
import Calendar from "../components/Calendar";
import { FolderSelect, folderLabel } from "../components/FolderPicker";
import {
  CalendarIcon,
  FolderIcon,
  HomeIcon,
  CheckIcon,
  NotesIcon,
} from "../components/icons";
import { createTask, listFolders, reopen } from "../lib/db";
import { onDbChanged, onTasksChanged } from "../lib/events";
import { formatDue } from "../lib/date";
import type { Folder } from "../lib/types";

/** Which inline panel is open below the composer, if any. */
type Panel = "date" | "folder" | null;

/** The window's width (QUICK_SIZE in lib.rs) and the room round the card. */
const WIDTH = 460;
const PAD = 10;

/** How Rust and this window agree on showing and hiding it (`usePopPhase`). */
const EVENTS = {
  open: "quick-focus",
  close: "quick-hide",
  closed: "quick_closed",
  isOpen: "quick_is_open",
};

const delay = (i: number) => ({ "--i": i }) as CSSProperties;

export default function QuickAdd() {
  const [title, setTitle] = useState("");
  const [due, setDue] = useState<string | null>(null);
  const [folder, setFolder] = useState<number | null>(null);
  const [folders, setFolders] = useState<Folder[]>([]);
  const [panel, setPanel] = useState<Panel>(null);
  const [notes, setNotes] = useState("");
  const [notesOpen, setNotesOpen] = useState(false);
  const files = useAttachmentDraft();
  // Bumped on each save to flash a brief "Added ✓" confirmation.
  const [added, setAdded] = useState(0);
  const cardRef = useRef<HTMLDivElement>(null);
  const innerRef = useRef<HTMLFormElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  // The window is as tall as the card. Anchored at its top edge it unfolds
  // downwards, and it is lifted only when it would run off the screen.
  const refit = useCardFit(cardRef, innerRef, { width: WIDTH, pad: PAD });

  const focusInput = () =>
    requestAnimationFrame(() => inputRef.current?.focus());

  const loadFolders = useCallback(() => {
    listFolders()
      .then(setFolders)
      .catch((err) => console.error("Failed to load folders:", err));
  }, []);

  const reset = useCallback(() => {
    setTitle("");
    setDue(null);
    setFolder(null);
    setPanel(null);
    setNotes("");
    setNotesOpen(false);
    // Files the user attached but never saved a task for shouldn't pile up.
    files.reset(true);
  }, [files.reset]);

  // Rust has the page play its exit first. An open panel stays as it is until
  // the next show, or the card would change size on its way out.
  const hide = useCallback(() => invoke<void>("hide_quick"), []);

  // Auto-focus on first mount.
  useEffect(() => {
    focusInput();
    loadFolders();
  }, [loadFolders]);

  // Whether anything is typed or picked that was never sent. The folder alone
  // doesn't count: it sticks after a send so a run of tasks lands together.
  const hasDraft =
    title.trim() !== "" || notes.trim() !== "" || due !== null || files.items.length > 0;
  const hasDraftRef = useRef(hasDraft);
  hasDraftRef.current = hasDraft;

  // An unsent draft stays when the setting says so (closing only the pickers);
  // otherwise the form starts empty.
  const { phase, onAnimationEnd } = usePopPhase<{ keepDraft?: boolean }>(
    EVENTS,
    (shown) => {
      if (shown?.keepDraft !== false && hasDraftRef.current) setPanel(null);
      else reset();
      loadFolders();
      setAdded(0);
      refit();
      focusInput();
    },
  );

  // Folders created in the main window should show up here too.
  useEffect(() => {
    const un = onTasksChanged(loadFolders);
    return () => {
      un.then((f) => f());
    };
  }, [loadFolders]);

  // Account linking toggled: this window's handle points at the old file.
  useEffect(() => {
    const un = onDbChanged(() => {
      reopen();
      setFolder(null);
      loadFolders();
    });
    return () => {
      un.then((f) => f());
    };
  }, [loadFolders]);

  // Escape closes an open panel first, then hides the window (never quits).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      if (panel) setPanel(null);
      else void hide();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [hide, panel]);

  // Hide the confirmation again a moment after it appears.
  useEffect(() => {
    if (!added) return;
    const t = setTimeout(() => setAdded(0), 1200);
    return () => clearTimeout(t);
  }, [added]);

  const send = useCallback(async () => {
    const t = title.trim();
    if (!t) {
      focusInput();
      return;
    }
    try {
      await createTask({
        title: t,
        dueDate: due,
        folderId: folder,
        notes: notes.trim(),
        attachments: files.items,
      });
    } catch (err) {
      console.error("Failed to save task:", err);
      return;
    }
    // Keep the window open so several tasks can be captured in a row; just
    // clear the form, confirm the save, and refocus. Esc / click-away dismiss.
    // The folder sticks so a run of tasks all land in the same place.
    setTitle("");
    setDue(null);
    setPanel(null);
    setNotes("");
    setNotesOpen(false);
    files.reset(false);
    setAdded((n) => n + 1);
    focusInput();
  }, [title, due, folder, notes, files.items, files.reset]);

  const goHome = useCallback(async () => {
    await invoke("open_main");
    await hide();
  }, [hide]);

  const toggle = (next: Panel) => setPanel((p) => (p === next ? null : next));

  return (
    <div className="flex h-screen w-screen items-start justify-center p-2.5">
      <div
        ref={cardRef}
        data-card
        data-phase={phase}
        onAnimationEnd={onAnimationEnd}
        className="relative w-full overflow-hidden rounded-[14px] border border-neutral-900/[0.12] bg-white shadow-[0_3px_9px_rgba(0,0,0,0.2)] dark:border-white/[0.12] dark:bg-[#1b1b1b] dark:shadow-[0_3px_9px_rgba(0,0,0,0.45)]"
      >
        {/* The dash the card opens out of. */}
        <div aria-hidden className="ink" />

        {/* At its natural height, which is what the window is sized to: the
            card around it may still be gliding there. */}
        <form
          ref={innerRef}
          className="flow-root p-2.5"
          onSubmit={(e) => {
            e.preventDefault();
            void send();
          }}
          {...fileIntakeProps((f) => {
            setNotesOpen(true);
            void files.add(f);
          })}
        >
          <input
            ref={inputRef}
            value={title}
            onChange={(e) => setTitle(e.target.value)}
            placeholder="What needs doing?"
            autoFocus
            className="line w-full bg-transparent px-2.5 pb-3 pt-2 text-[17px] text-neutral-900 outline-none placeholder:text-neutral-400 dark:text-neutral-50 dark:placeholder:text-neutral-500"
          />

          <div
            style={delay(1)}
            className="line flex items-center gap-1 border-t border-neutral-900/[0.07] pt-2.5 dark:border-white/[0.07]"
          >
            <button
              type="button"
              onClick={() => toggle("date")}
              className={[
                "inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[13px]",
                due
                  ? "accent-soft"
                  : "text-neutral-500 hover:bg-black/5 dark:text-neutral-400 dark:hover:bg-white/10",
              ].join(" ")}
            >
              <CalendarIcon className="text-[15px]" />
              <span key={due} className="fx-roll">
                {due ? formatDue(due) : "Date"}
              </span>
            </button>

            <button
              type="button"
              onClick={() => toggle("folder")}
              className={[
                "inline-flex max-w-[130px] items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[13px]",
                folder !== null
                  ? "accent-soft"
                  : "text-neutral-500 hover:bg-black/5 dark:text-neutral-400 dark:hover:bg-white/10",
              ].join(" ")}
            >
              <FolderIcon className="shrink-0 text-[15px]" />
              <span key={folder} className="fx-roll truncate">
                {folder === null ? "Folder" : folderLabel(folders, folder)}
              </span>
            </button>

            <button
              type="button"
              onClick={() => setNotesOpen((v) => !v)}
              className={[
                "inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1.5 text-[13px]",
                notesOpen || notes.trim() || files.items.length > 0
                  ? "accent-soft"
                  : "text-neutral-500 hover:bg-black/5 dark:text-neutral-400 dark:hover:bg-white/10",
              ].join(" ")}
            >
              <NotesIcon className="text-[15px]" />
              Notes
            </button>

            {added > 0 && (
              <span
                key={added}
                className="confirm-pop inline-flex items-center gap-1 text-[13px] text-emerald-600 dark:text-emerald-400"
              >
                <CheckIcon className="text-[14px]" strokeWidth={2.5} />
                Added
              </span>
            )}

            <div className="ml-auto flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => void goHome()}
                title="Open full app"
                className="inline-flex items-center gap-1.5 rounded-lg px-2 py-2 text-[13px] text-neutral-500 hover:bg-black/5 dark:text-neutral-400 dark:hover:bg-white/10"
              >
                <HomeIcon className="text-[15px]" />
              </button>
              <button
                type="submit"
                disabled={!title.trim() || files.busy}
                className="accent accent-hover rounded-lg px-3.5 py-1.5 text-[13px] font-medium disabled:bg-neutral-900/[0.06] disabled:text-neutral-400 dark:disabled:bg-white/[0.07] dark:disabled:text-neutral-500"
              >
                Add
              </button>
            </div>
          </div>

          {notesOpen && (
            <div className="fx-appear">
              <textarea
                value={notes}
                onChange={(e) => setNotes(e.target.value)}
                placeholder="Add notes..."
                className="mt-2.5 block w-full resize-none rounded-lg border border-neutral-900/10 bg-transparent px-3 py-2 text-[14px] text-neutral-900 outline-none transition-colors placeholder:text-neutral-400 focus:border-neutral-900/30 dark:border-white/10 dark:text-neutral-50 dark:focus:border-white/30"
                rows={3}
              />
              <AttachmentBar
                className="mt-2"
                items={files.items}
                busy={files.busy}
                error={files.error}
                onFiles={(f) => void files.add(f)}
                onRemove={files.remove}
                holdQuick
              />
            </div>
          )}

          {panel === "date" && (
            <div className="fx-appear mt-2.5">
              <Calendar
                value={due}
                onChange={(v) => {
                  setDue(v);
                  setPanel(null);
                  focusInput();
                }}
              />
            </div>
          )}

          {panel === "folder" && (
            <div className="fx-appear mt-2.5">
              <FolderSelect
                folders={folders}
                value={folder}
                onChange={(id) => {
                  setFolder(id);
                  setPanel(null);
                  focusInput();
                }}
              />
            </div>
          )}
        </form>
      </div>
    </div>
  );
}
