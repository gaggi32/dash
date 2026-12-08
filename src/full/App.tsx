import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { CogIcon } from "../components/CogIcon";
import { Presence } from "../components/motion/Presence";
import { useGlide } from "../components/motion/useGlide";
import { useListMotion } from "../components/motion/useListMotion";
import {
  countTasks,
  createFolder,
  deleteFolder,
  deleteTask,
  listFolders,
  listTasks,
  moveTasks,
  renameFolder,
  reopen,
  setCompleted,
  updateTask,
} from "../lib/db";
import { onDbChanged, onTasksChanged } from "../lib/events";
import { isLinked } from "../lib/link";
import { missedEntries, planWhatsNew, type ChangelogEntry } from "../lib/changelog";
import { RELEASES } from "../lib/releases";
import { adoptLegacySettings, getSettings, saveSettings } from "../lib/settings";
import {
  appVersion,
  autoCheck,
  dismissUpdate,
  installLabel,
  installUpdate,
  openDownloadPage,
  type FoundUpdate,
} from "../lib/updates";
import type {
  Filter,
  Folder,
  FolderCounts,
  FolderScope,
  SortKey,
  Task,
} from "../lib/types";
import { scopeFrom } from "../lib/types";
import DashMark from "../components/DashMark";
import {
  ArchiveIcon,
  CalendarIcon,
  CheckCheckIcon,
  CheckSquareIcon,
  ChevronLeft,
  FolderIcon,
  InboxIcon,
  MenuIcon,
  XIcon,
} from "../components/icons";
import FolderList from "./FolderList";
import NotesPanel from "./NotesPanel";
import SelectionBar from "./SelectionBar";
import Settings from "./Settings";
import SortMenu from "./SortMenu";
import TaskComposer from "./TaskComposer";
import TaskRow from "./TaskRow";
import WhatsNew, { ReleaseEntries } from "./WhatsNew";

type View = "home" | "settings";

const FILTERS: { key: Filter; label: string }[] = [
  { key: "all", label: "All" },
  { key: "active", label: "Active" },
  { key: "completed", label: "Done" },
];

const NO_COUNTS: FolderCounts = { all: 0, unfiled: 0, byFolder: {} };

/** How often a linked account re-reads the shared file. See the poll effect. */
const POLL_MS = 3000;

/**
 * Keeps the previous value when the new one is deep-equal, so the poll below
 * doesn't re-render the list (blowing away hover and edit state) on every tick
 * when nothing has actually changed.
 */
function keepIfSame<T>(prev: T, next: T): T {
  return JSON.stringify(prev) === JSON.stringify(next) ? prev : next;
}

export default function App() {
  const [tasks, setTasks] = useState<Task[]>([]);
  /** The folder and filter `tasks` is for, which lags behind a click. */
  const [scene, setScene] = useState("");
  const listRef = useRef<HTMLUListElement>(null);
  useListMotion(listRef, scene);
  const filters = useGlide<HTMLDivElement>();
  /** The settings cog's one-tooth turn on hover is running. */
  const [cogTurning, setCogTurning] = useState(false);
  const [folders, setFolders] = useState<Folder[]>([]);
  const [counts, setCounts] = useState<FolderCounts>(NO_COUNTS);
  const [filter, setFilter] = useState<Filter>("active");
  const [sort, setSort] = useState<SortKey>("due");
  const [scope, setScope] = useState<FolderScope>("all");
  /** Set once the folder last open has been read, so the "all" before it isn't saved over it. */
  const scopeRestored = useRef(false);
  /** Set by the first reload, so an empty folder list means "no folders", not "not loaded yet". */
  const [foldersLoaded, setFoldersLoaded] = useState(false);
  const [view, setView] = useState<View>("home");
  /** Back from Settings, the list comes in from the left. */
  const [returned, setReturned] = useState(false);
  const [linked, setLinked] = useState(false);
  /** A newer release found by the daily check, until the user dismisses it. */
  const [update, setUpdate] = useState<FoundUpdate | null>(null);
  /** The notes of every release it brings, parsed once; shown under the notice on request. */
  const updateNotes = useMemo(() => missedEntries(update?.missed), [update]);
  const [notesOpen, setNotesOpen] = useState(false);
  /** While the update downloads: percent, or -1 while the size is unknown. */
  const [installing, setInstalling] = useState<number | null>(null);
  const [installError, setInstallError] = useState<string | null>(null);
  /** CHANGELOG.md entries since the version last seen, until "Got it". */
  const [news, setNews] = useState<{
    version: string;
    entries: ChangelogEntry[];
    more: boolean;
  } | null>(null);
  const [navOpen, setNavOpen] = useState(false);
  const [selectMode, setSelectMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<number>>(new Set());
  const lastSelectedIndex = useRef<number | null>(null);
  /** Task whose notes are open in the right-hand sidebar, if any. */
  const [notesId, setNotesId] = useState<number | null>(null);
  const notesTask =
    notesId === null ? null : (tasks.find((t) => t.id === notesId) ?? null);

  const reload = useCallback(async () => {
    try {
      const [t, f, c] = await Promise.all([
        listTasks(filter, sort, scope),
        listFolders(),
        // Badges always count what's still to do, whatever the active filter.
        countTasks("active"),
      ]);
      setTasks((prev) => keepIfSame(prev, t));
      setScene(`${filter} ${scope}`);
      setFolders((prev) => keepIfSame(prev, f));
      setFoldersLoaded(true);
      setCounts((prev) => keepIfSame(prev, c));
    } catch (err) {
      console.error("Failed to load tasks:", err);
    }
  }, [filter, sort, scope]);

  // Rust applies the hotkey and the fullscreen-topmost watchdog itself at
  // startup; this window only carries 0.4.x settings over from localStorage,
  // once (the update check below waits for it).
  useEffect(() => {
    void adoptLegacySettings();
    void isLinked()
      .then(setLinked)
      .catch(() => setLinked(false));
    void autoCheck().then(setUpdate);
  }, []);

  // Open on the folder last open, which settings.json keeps (not localStorage,
  // which WebView2 loses the latest writes of when the app is killed).
  useEffect(() => {
    void getSettings()
      .then((s) => setScope(scopeFrom(s.lastScope)))
      .catch((err) => console.error("Failed to read the last folder:", err))
      .finally(() => {
        scopeRestored.current = true;
      });
  }, []);

  // What's new since the version last seen. That version is kept in
  // settings.json, never localStorage (lost when the tray app is killed).
  useEffect(() => {
    void Promise.all([getSettings(), appVersion()])
      .then(([s, running]) => {
        const plan = planWhatsNew(RELEASES, s.lastSeenVersion, running);
        if (plan.kind === "show") {
          setNews({ version: running, entries: plan.entries, more: plan.more });
        }
        // A fresh install, or an update from before the card: no history.
        if (plan.kind === "remember") return markSeen(running);
      })
      .catch((err) => console.error("Failed to read the version seen:", err));
  }, []);

  useEffect(() => {
    if (!scopeRestored.current) return;
    void saveSettings({ lastScope: String(scope) }).catch((err) =>
      console.error("Failed to remember the folder:", err),
    );
  }, [scope]);

  // The folder last open was deleted (here, or by a linked account).
  useEffect(() => {
    if (foldersLoaded && typeof scope === "number" && !folders.some((f) => f.id === scope)) {
      setScope("all");
    }
  }, [foldersLoaded, folders, scope]);

  // Reload whenever the filter, sort or selected folder changes.
  useEffect(() => {
    void reload();
  }, [reload]);

  // Live updates inside this app process: any window writing to the DB
  // broadcasts `tasks-changed`.
  useEffect(() => {
    const un = onTasksChanged(() => void reload());
    return () => {
      un.then((f) => f());
    };
  }, [reload]);

  // Linking was switched on or off in Settings, so the cached handle is now
  // pointing at the wrong file.
  useEffect(() => {
    const un = onDbChanged(() => {
      reopen();
      void isLinked()
        .then(setLinked)
        .catch(() => setLinked(false));
      void reload();
    });
    return () => {
      un.then((f) => f());
    };
  }, [reload]);

  // While linked, the other Windows account writes to the shared file from its
  // own process in its own session, where Tauri events can't reach. Polling is
  // the only way to notice. A window focus forces an extra refresh so switching
  // back to Dash always shows current data straight away.
  useEffect(() => {
    if (!linked) return;
    const id = setInterval(() => void reload(), POLL_MS);
    const onFocus = () => void reload();
    window.addEventListener("focus", onFocus);
    return () => {
      clearInterval(id);
      window.removeEventListener("focus", onFocus);
    };
  }, [linked, reload]);

  const markSeen = async (version: string) => {
    try {
      await saveSettings({ lastSeenVersion: version });
    } catch (err) {
      console.error("Failed to remember the version seen:", err);
    }
  };

  const removeFolder = async (id: number) => {
    await deleteFolder(id);
    // Don't strand the view on a folder that no longer exists.
    if (scope === id) setScope("all");
  };

  // Drop any selected id that no longer appears in the list — e.g. it was
  // deleted elsewhere, or filtered out by a scope/filter change.
  useEffect(() => {
    setSelectedIds((prev) => {
      if (prev.size === 0) return prev;
      const live = new Set(tasks.map((t) => t.id));
      const next = new Set<number>();
      for (const id of prev) if (live.has(id)) next.add(id);
      return next.size === prev.size ? prev : next;
    });
    // Same for the notes sidebar, so it doesn't spring back open if the task
    // reappears later. The panel has already flushed its draft on unmount.
    setNotesId((id) => (id !== null && !tasks.some((t) => t.id === id) ? null : id));
  }, [tasks]);

  const exitSelectMode = () => {
    setSelectMode(false);
    setSelectedIds(new Set());
    lastSelectedIndex.current = null;
  };

  // Supports shift-click range selection, using each task's position in the
  // currently rendered (filtered/sorted) list.
  const toggleSelect = (id: number, index: number, e: React.MouseEvent) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (e.shiftKey && lastSelectedIndex.current !== null) {
        const [start, end] = [lastSelectedIndex.current, index].sort((a, b) => a - b);
        for (let i = start; i <= end; i++) next.add(tasks[i].id);
      } else if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
    lastSelectedIndex.current = index;
  };

  const moveSelected = async (folderId: number | null) => {
    await moveTasks([...selectedIds], folderId);
    setSelectedIds(new Set());
  };

  const selectAll = () => {
    setSelectedIds(new Set(tasks.map((t) => t.id)));
    lastSelectedIndex.current = tasks.length - 1;
  };

  return (
    // A flex row so the notes sidebar can dock against the window's right edge.
    // The task column is capped and centred in the window (`.main-col`), not in
    // the space left over, so opening the notes narrows it instead of sliding it.
    <div className="app-bg relative flex h-screen overflow-clip text-neutral-900 dark:text-neutral-100">
      <div className="main-col relative flex h-full min-w-0 max-w-5xl flex-1">
        {view === "settings" ? (
          <SettingsView
            key="settings"
            onBack={() => {
              setReturned(true);
              setView("home");
            }}
          />
        ) : (
          <>
            {/* Scrim behind the drawer; only ever visible under `sm`. */}
            <Presence
              when={navOpen}
              motion="own"
              className="fx-scrim absolute inset-0 z-30 sm:hidden"
            >
              <button
                type="button"
                aria-label="Close folders"
                onClick={() => setNavOpen(false)}
                className="no-press h-full w-full bg-neutral-950/40"
              />
            </Presence>

            <FolderList
              open={navOpen}
              onClose={() => setNavOpen(false)}
              folders={folders}
              counts={counts}
              scope={scope}
              onSelect={setScope}
              onCreate={(name) => void createFolder(name)}
              onRename={(id, name) => void renameFolder(id, name)}
              onDelete={(id) => void removeFolder(id)}
            />

            <div
              key="home"
              data-from={returned ? "left" : undefined}
              className="fx-screen flex min-h-0 min-w-0 flex-1 flex-col"
            >
              <header className="flex items-center gap-3 px-4 pb-3 pt-6 sm:px-6">
                <button
                  type="button"
                  onClick={() => setNavOpen(true)}
                  title="Folders"
                  className="-ml-1 inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-lg text-[18px] text-neutral-500 transition-colors hover:bg-neutral-200/70 hover:text-neutral-900 sm:hidden dark:text-neutral-400 dark:hover:bg-neutral-800 dark:hover:text-neutral-100"
                >
                  <MenuIcon />
                </button>
                <DashMark className="hidden h-9 w-9 shrink-0 sm:block" />
                <div className="min-w-0 leading-tight">
                  <h1 className="truncate text-lg font-medium">Dash</h1>
                  <p className="truncate text-xs text-neutral-500 dark:text-neutral-400">
                    <span key={counts.all} className="fx-roll">
                      {counts.all === 0
                        ? "All clear"
                        : `${counts.all} task${counts.all === 1 ? "" : "s"} to go`}
                    </span>
                    {linked ? " · shared" : ""}
                  </p>
                </div>

                <button
                  type="button"
                  onClick={() => {
                    setNotesId(null);
                    setView("settings");
                  }}
                  onPointerEnter={() => setCogTurning(true)}
                  className="ml-auto inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-lg text-[18px] text-neutral-500 transition-colors hover:bg-neutral-200/70 hover:text-neutral-900 dark:text-neutral-400 dark:hover:bg-neutral-800 dark:hover:text-neutral-100"
                  title="Settings"
                >
                  {/* Turns one tooth on hover (index.css, .cog-turn). */}
                  <CogIcon
                    className={`block${cogTurning ? " cog-turn" : ""}`}
                    onAnimationEnd={() => setCogTurning(false)}
                  />
                </button>
              </header>

              <Presence when={update} motion="fold" className="shrink-0">
                {(update) => (
                <div className="surface mx-4 mb-3 rounded-lg px-3 py-2 text-[13px] sm:mx-6">
                  <div className="flex items-center gap-3">
                    <span className="min-w-0 flex-1 truncate text-neutral-600 dark:text-neutral-300">
                      {installError ?? `Dash ${update.version} is available.`}
                    </span>
                    {updateNotes.length > 0 && (
                      <button
                        type="button"
                        aria-expanded={notesOpen}
                        aria-controls="update-notes"
                        onClick={() => setNotesOpen((open) => !open)}
                        className="shrink-0 text-neutral-500 underline-offset-2 hover:underline dark:text-neutral-400"
                      >
                        {notesOpen ? "Hide what's new" : "What's new"}
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => {
                        setInstalling(-1);
                        setInstallError(null);
                        // Restarts the app when done: only a failure comes back.
                        installUpdate(setInstalling).catch(() => {
                          setInstalling(null);
                          setInstallError("Could not install it here.");
                        });
                      }}
                      disabled={installing !== null}
                      className="shrink-0 font-medium text-neutral-900 underline-offset-2 hover:underline disabled:opacity-60 dark:text-neutral-100"
                    >
                      {installLabel(update.version, installing)}
                    </button>
                    <button
                      type="button"
                      onClick={() => void openDownloadPage()}
                      className="shrink-0 text-neutral-500 underline-offset-2 hover:underline dark:text-neutral-400"
                    >
                      Download
                    </button>
                    <button
                      type="button"
                      disabled={installing !== null}
                      onClick={() => {
                        void dismissUpdate(update.version);
                        setUpdate(null);
                      }}
                      className="shrink-0 text-neutral-500 hover:text-neutral-900 dark:text-neutral-400 dark:hover:text-neutral-100"
                    >
                      Not now
                    </button>
                  </div>
                  <Presence
                    when={notesOpen && updateNotes.length > 0}
                    motion="fold"
                    id="update-notes"
                  >
                    <div className="tidy-scroll mt-2.5 max-h-72 overflow-y-auto pr-1">
                      <ReleaseEntries entries={updateNotes} />
                    </div>
                  </Presence>
                </div>
                )}
              </Presence>

              <Presence when={news} motion="fold" className="shrink-0">
                {(n) => (
                  <WhatsNew
                    version={n.version}
                    entries={n.entries}
                    more={n.more}
                    onDone={() => {
                      void markSeen(n.version);
                      setNews(null);
                    }}
                  />
                )}
              </Presence>

              <div className="flex items-center gap-2 px-4 pb-3 sm:px-6">
                <div
                  ref={filters.box}
                  className="relative flex min-w-0 rounded-lg bg-neutral-900/[0.06] p-0.5 dark:bg-white/[0.07]"
                >
                  <span
                    ref={filters.mark}
                    aria-hidden
                    className="fx-mark rounded-md bg-white shadow-sm dark:bg-neutral-700 dark:shadow-none"
                  />
                  {FILTERS.map((f) => (
                    <button
                      key={f.key}
                      type="button"
                      data-on={filter === f.key}
                      aria-pressed={filter === f.key}
                      onClick={() => setFilter(f.key)}
                      className={[
                        "no-press relative truncate rounded-md px-2.5 py-1 text-[13px] transition-colors sm:px-3.5",
                        filter === f.key
                          ? "text-neutral-900 dark:text-neutral-50"
                          : "text-neutral-500 hover:text-neutral-900 dark:text-neutral-400 dark:hover:text-neutral-100",
                      ].join(" ")}
                    >
                      {f.label}
                    </button>
                  ))}
                </div>

                <div className="ml-auto flex shrink-0 items-center gap-2">
                  <button
                    type="button"
                    onClick={() => (selectMode ? exitSelectMode() : setSelectMode(true))}
                    title={selectMode ? "Cancel selection" : "Select tasks"}
                    className={[
                      "inline-flex h-8 w-8 items-center justify-center rounded-lg transition-colors",
                      selectMode
                        ? "accent"
                        : "text-neutral-500 hover:bg-neutral-200/70 hover:text-neutral-900 dark:text-neutral-400 dark:hover:bg-neutral-800 dark:hover:text-neutral-100",
                    ].join(" ")}
                  >
                    {selectMode ? (
                      <XIcon key="x" className="fx-land text-[15px]" />
                    ) : (
                      <CheckSquareIcon key="select" className="text-[15px]" />
                    )}
                  </button>
                  <SortMenu
                    value={filter === "nextWeek" ? "nextWeek" : sort}
                    onChange={(v) => {
                      if (v === "nextWeek") {
                        setFilter("nextWeek");
                      } else {
                        setSort(v);
                        if (filter === "nextWeek") setFilter("active");
                      }
                    }}
                  />
                </div>
              </div>

              <div className="px-4 pb-3 sm:px-6">
                <TaskComposer folders={folders} scope={scope} />
              </div>

              {/* Above the list: its rows are layers of their own while they
                  move. Below the composer, whose popovers clear this bar. */}
              <Presence when={selectMode} motion="fold" className="relative z-10 shrink-0">
                <div className="px-4 sm:px-6">
                  <SelectionBar
                    count={selectedIds.size}
                    total={tasks.length}
                    folders={folders}
                    onMove={(folderId) => void moveSelected(folderId)}
                    onSelectAll={selectAll}
                    onClear={() =>
                      selectedIds.size > 0
                        ? setSelectedIds(new Set())
                        : exitSelectMode()
                    }
                  />
                </div>
              </Presence>

              <main className="tidy-scroll flex min-h-0 flex-1 flex-col overflow-y-auto overflow-x-hidden px-4 pb-8 pt-1 sm:px-6">
                {tasks.length === 0 && foldersLoaded && (
                  <EmptyState key={`${filter} ${scope}`} filter={filter} scope={scope} />
                )}
                {/* Mounted even when empty: the last task leaves from it. */}
                <ul
                  ref={listRef}
                  className={`relative space-y-2${tasks.length === 0 ? " -order-1" : ""}`}
                >
                    {tasks.map((task, index) => (
                      <TaskRow
                        key={task.id}
                        task={task}
                        folders={folders}
                        selectable={selectMode}
                        selected={selectedIds.has(task.id)}
                        onSelectToggle={(e) => toggleSelect(task.id, index, e)}
                        onToggle={(completed) =>
                          void setCompleted(task.id, completed)
                        }
                        onSave={(fields) => void updateTask(task.id, fields)}
                        onDelete={() => void deleteTask(task.id)}
                        notesOpen={notesId === task.id}
                        onToggleNotes={() =>
                          setNotesId((id) => (id === task.id ? null : task.id))
                        }
                      />
                    ))}
                </ul>
              </main>
            </div>
          </>
        )}
      </div>

      {/* Scrim behind the notes drawer; only below `lg`, where it overlays the list. */}
      <Presence
        when={view === "home" && notesTask !== null}
        motion="own"
        className="fx-scrim absolute inset-0 z-30 lg:hidden"
        data-keeps-edit
      >
        <button
          type="button"
          aria-label="Close notes"
          onClick={() => setNotesId(null)}
          className="no-press h-full w-full bg-neutral-950/30"
        />
      </Presence>
      <Presence when={view === "home" && notesTask} motion="own" className="side" data-keeps-edit>
        {(task) => (
          <NotesPanel
            // Keyed by task so switching tasks remounts it: the old panel
            // flushes its own draft, the new one starts from the new notes.
            key={task.id}
            task={task}
            folders={folders}
            onSave={(notes) => updateTask(task.id, { notes })}
            onSaveAttachments={(attachments) => updateTask(task.id, { attachments })}
            onClose={() => setNotesId(null)}
          />
        )}
      </Presence>
    </div>
  );
}

function SettingsView({ onBack }: { onBack: () => void }) {
  // Esc returns to the task list, like a back gesture.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onBack();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onBack]);

  return (
    <div
      data-from="right"
      className="fx-screen mx-auto flex min-h-0 w-full max-w-2xl flex-1 flex-col"
    >
      <header className="flex items-center gap-3 px-4 pb-3 pt-6 sm:px-6">
        <button
          type="button"
          onClick={onBack}
          className="inline-flex h-9 w-9 items-center justify-center rounded-lg text-[18px] text-neutral-500 transition-colors hover:bg-neutral-200/70 hover:text-neutral-900 dark:text-neutral-400 dark:hover:bg-neutral-800 dark:hover:text-neutral-100"
          title="Back"
        >
          <ChevronLeft />
        </button>
        <div className="leading-tight">
          <h1 className="text-lg font-medium">Settings</h1>
          <p className="text-xs text-neutral-500 dark:text-neutral-400">
            Hotkey, startup, sharing &amp; updates
          </p>
        </div>
      </header>

      <main className="tidy-scroll min-h-0 flex-1 overflow-y-auto px-4 pb-8 pt-2 sm:px-6">
        <Settings />
      </main>
    </div>
  );
}

function EmptyState({ filter, scope }: { filter: Filter; scope: FolderScope }) {
  const copy =
    scope !== "all" && filter === "all"
      ? {
          title: scope === "unfiled" ? "Nothing unfiled" : "This folder is empty",
          sub:
            scope === "unfiled"
              ? "Tasks you haven't filed into a folder collect here."
              : "Add a task above and it lands straight in this folder.",
          Icon: scope === "unfiled" ? InboxIcon : FolderIcon,
        }
      : filter === "completed"
        ? {
            title: "Nothing finished yet",
            sub: "Completed tasks will collect here.",
            Icon: ArchiveIcon,
          }
        : filter === "active"
          ? {
              title: "You're all caught up",
              sub: "No active tasks — enjoy the calm.",
              Icon: CheckCheckIcon,
            }
          : filter === "nextWeek"
            ? {
                title: "Nothing due soon",
                sub: "Tasks due in the next 7 days will show up here.",
                Icon: CalendarIcon,
              }
            : {
                title: "A clean slate",
                sub: "Add one above, or press your global hotkey anywhere to capture a task in a flash.",
                Icon: InboxIcon,
              };

  return (
    <div className="fx-appear mt-20 flex flex-col items-center text-center">
      <div className="mb-3 text-[28px] text-neutral-400 dark:text-neutral-500">
        <copy.Icon />
      </div>
      <h2 className="text-base font-medium">{copy.title}</h2>
      <p className="mt-1 max-w-xs text-sm text-neutral-500 dark:text-neutral-400">
        {copy.sub}
      </p>
    </div>
  );
}
