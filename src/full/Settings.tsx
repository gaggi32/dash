import { useEffect, useRef, useState } from "react";
import { disable, enable, isEnabled } from "@tauri-apps/plugin-autostart";
import {
  acceleratorToKeys,
  DEFAULT_HOTKEY,
  eventToChord,
  resumeHotkey,
  setHotkey,
  suspendHotkey,
} from "../lib/shortcut";
import { KeyboardIcon, UsersIcon } from "../components/icons";
import { Presence } from "../components/motion/Presence";
import { Switch } from "../components/Switch";
import {
  copySharedTasks,
  hasSharedList,
  isLinked,
  sharingSupported,
  startSharing,
  stopSharing,
  type Copied,
} from "../lib/link";
import { getSettings, saveSettings } from "../lib/settings";
import { missedEntries, type ChangelogEntry } from "../lib/changelog";
import { ReleaseEntries } from "./WhatsNew";
import {
  appVersion,
  checkUpdate,
  installLabel,
  installUpdate,
  openDownloadPage,
  setCheckUpdates,
} from "../lib/updates";

const tasks = (n: number) => `${n} task${n === 1 ? "" : "s"}`;

function copiedNote({ added, updated }: Copied): string {
  if (added + updated === 0) return "Your list already has every shared task.";
  const parts = [
    added > 0 && `Copied ${tasks(added)} to your list.`,
    updated > 0 && `Updated ${tasks(updated)}.`,
  ];
  return parts.filter(Boolean).join(" ");
}

export default function Settings() {
  // Empty until the saved settings arrive from Rust.
  const [hotkey, setHotkeyValue] = useState("");
  const [recording, setRecording] = useState(false);
  // Live preview of keys held while recording (modifiers, then the final key).
  const [preview, setPreview] = useState<string>("");
  const [status, setStatus] = useState<string | null>(null);
  const [autostart, setAutostart] = useState(false);
  const [stayOnTop, setStayOnTop] = useState(false);
  const [keepDraft, setKeepDraft] = useState(true);
  // Account linking: whether this platform offers it, whether it's on, and a
  // line of feedback after the merge that runs on first link.
  const [sharing, setSharing] = useState(false);
  const [linked, setLinkedState] = useState(false);
  const [linking, setLinking] = useState(false);
  const [linkNote, setLinkNote] = useState<string | null>(null);
  /** Turning sharing off first asks what happens to the shared tasks. */
  const [leaving, setLeaving] = useState(false);
  /** A shared list this account isn't using: its tasks can be copied over. */
  const [sharedList, setSharedList] = useState(false);
  const recorderRef = useRef<HTMLButtonElement>(null);
  // Tracks whether a recording is in progress so we can restore the previous
  // hotkey if the panel closes mid-record (but never after a real commit).
  const recordingRef = useRef(false);

  useEffect(() => {
    getSettings()
      .then((s) => {
        // A recording may already have committed a newer binding.
        setHotkeyValue((current) => current || s.hotkey);
        setStayOnTop(s.stayOnTopFullscreen);
        setKeepDraft(s.keepQuickDraft);
      })
      .catch((e) => console.error("Failed to load settings:", e));

    isEnabled()
      .then(setAutostart)
      .catch((e) => console.error("autostart isEnabled failed:", e));

    sharingSupported()
      .then(setSharing)
      .catch(() => setSharing(false));
    isLinked()
      .then(setLinkedState)
      .catch(() => setLinkedState(false));
    hasSharedList()
      .then(setSharedList)
      .catch(() => setSharedList(false));

    // Safety net: if Settings unmounts while still listening, give the old
    // hotkey back so the user is never left without a working shortcut.
    return () => {
      if (recordingRef.current) void resumeHotkey();
    };
  }, []);

  const flash = (msg: string) => {
    setStatus(msg);
    setTimeout(() => setStatus(null), 2200);
  };

  // Commit a new binding (re-registers the global shortcut as a side effect).
  const apply = async (accelerator: string) => {
    recordingRef.current = false;
    try {
      await setHotkey(accelerator);
      setHotkeyValue(accelerator);
      flash("Saved");
    } catch (err) {
      flash(`Couldn't bind: ${String(err)}`);
      void resumeHotkey();
    }
  };

  // Abort recording without changing the binding; restore the old shortcut.
  const cancelRecording = () => {
    recordingRef.current = false;
    setRecording(false);
    setPreview("");
    void resumeHotkey();
  };

  // While recording, intercept every keydown and translate it to an accelerator.
  useEffect(() => {
    if (!recording) return;

    const onKey = (e: KeyboardEvent) => {
      e.preventDefault();
      e.stopPropagation();

      if (e.key === "Escape") {
        cancelRecording();
        return;
      }

      const chord = eventToChord(e);
      setPreview(chord.accelerator);

      // Only commit once it's a real, modifier-backed shortcut.
      if (chord.complete && chord.hasModifier) {
        setRecording(false);
        setPreview("");
        void apply(chord.accelerator);
      }
    };

    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [recording]);

  const startRecording = async () => {
    setPreview("");
    // Free the OS-level shortcut first so we can capture ANY combo — including
    // the one that's currently bound — without the OS swallowing it.
    await suspendHotkey();
    recordingRef.current = true;
    setRecording(true);
    recorderRef.current?.focus();
  };

  // Copying a long list, or its files, can take a moment, so everything about
  // sharing stays disabled until it is done.
  const changeLink = async (action: () => Promise<string>, failed: string) => {
    setLinking(true);
    setLinkNote(null);
    try {
      setLinkNote(await action());
    } catch (err) {
      console.error(failed, err);
      setLinkNote(`${failed} ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setLinking(false);
    }
  };

  const share = () =>
    changeLink(async () => {
      const copied = await startSharing();
      setLinkedState(true);
      setSharedList(true);
      return copied > 0
        ? `Shared. Copied ${tasks(copied)} across.`
        : "Shared. Nothing new to copy.";
    }, "Couldn't start sharing.");

  const unshare = (copy: boolean) =>
    changeLink(
      async () => {
        const copied = await stopSharing(copy);
        setLinkedState(false);
        setLeaving(false);
        return copied
          ? `Sharing is off. ${copiedNote(copied)}`
          : "Sharing is off. The shared tasks are still in the shared list.";
      },
      copy
        ? "Couldn't copy the tasks, so sharing is still on."
        : "Couldn't stop sharing.",
    );

  const copyShared = () =>
    changeLink(
      async () => copiedNote(await copySharedTasks()),
      "Couldn't copy all the tasks. You can try again.",
    );

  const toggleAutostart = async (next: boolean) => {
    try {
      if (next) await enable();
      else await disable();
      setAutostart(next);
    } catch (err) {
      console.error("autostart toggle failed:", err);
    }
  };

  const toggleStayOnTop = async (next: boolean) => {
    try {
      const saved = await saveSettings({ stayOnTopFullscreen: next });
      setStayOnTop(saved.stayOnTopFullscreen);
    } catch (err) {
      console.error("stay-on-top toggle failed:", err);
    }
  };

  const toggleKeepDraft = async (next: boolean) => {
    try {
      const saved = await saveSettings({ keepQuickDraft: next });
      setKeepDraft(saved.keepQuickDraft);
    } catch (err) {
      console.error("keep-draft toggle failed:", err);
    }
  };

  const keys = acceleratorToKeys(
    recording ? preview || "…" : hotkey,
  );

  return (
    <div className="surface space-y-5 rounded-xl p-5 text-sm">
      <div>
        <div className="mb-2 flex items-center justify-between">
          <h2>Global hotkey</h2>
          {status && (
            <span key={status} className="fx-appear text-xs text-neutral-600 dark:text-neutral-300">
              {status}
            </span>
          )}
        </div>

        <button
          ref={recorderRef}
          type="button"
          onClick={() => (recording ? cancelRecording() : void startRecording())}
          onBlur={() => {
            if (recording) cancelRecording();
          }}
          className={[
            "no-press group flex w-full items-center gap-3 rounded-lg border px-4 py-3 text-left transition-colors",
            recording
              ? "accent-soft border-neutral-500 dark:border-neutral-400"
              : "border-neutral-900/10 hover:border-neutral-900/25 dark:border-white/10 dark:hover:border-white/25",
          ].join(" ")}
        >
          <KeyboardIcon
            className={[
              "text-[20px] transition-colors",
              recording
                ? "text-neutral-700 dark:text-neutral-200"
                : "text-neutral-400 group-hover:text-neutral-600 dark:group-hover:text-neutral-300",
            ].join(" ")}
          />

          <div className="flex flex-1 flex-wrap items-center gap-1.5">
            {recording && !preview ? (
              <span className="text-[13px] text-neutral-500 dark:text-neutral-400">
                Press your shortcut…
              </span>
            ) : (
              keys.map((k, i) => (
                <kbd
                  key={`${k}-${i}`}
                  className="fx-appear min-w-[26px] rounded-md border border-neutral-900/[0.12] px-2 py-1 text-center font-[inherit] text-[12px] text-neutral-700 dark:border-white/[0.14] dark:text-neutral-200"
                >
                  {k}
                </kbd>
              ))
            )}
          </div>

          <span
            className={[
              "shrink-0 rounded-md px-2.5 py-1 text-[12px] transition-colors",
              recording
                ? "accent"
                : "bg-neutral-100 text-neutral-500 group-hover:bg-neutral-200 dark:bg-neutral-800 dark:text-neutral-300 dark:group-hover:bg-neutral-700",
            ].join(" ")}
          >
            {recording ? "Listening" : "Rebind"}
          </span>
        </button>

        <div className="mt-2 flex items-center justify-between">
          <p className="text-xs text-neutral-500 dark:text-neutral-400">
            {recording
              ? "Hold modifiers + a key. Esc to cancel."
              : "Click, then press the keys you want."}
          </p>
          {hotkey && hotkey !== DEFAULT_HOTKEY && !recording && (
            <button
              type="button"
              onClick={() => void apply(DEFAULT_HOTKEY)}
              className="text-xs font-medium text-neutral-500 underline-offset-2 transition-colors hover:text-neutral-900 hover:underline dark:hover:text-neutral-100"
            >
              Reset to default
            </button>
          )}
        </div>
      </div>

      <div className="h-px bg-neutral-900/[0.07] dark:bg-white/[0.07]" />

      <div className="flex items-start gap-3">
<Switch label="Launch at login" on={autostart} onChange={(next) => void toggleAutostart(next)} />
        <span>
          <span className="block">Launch at login</span>
          <span className="block text-xs text-neutral-500 dark:text-neutral-400">
            Starts hidden in the tray, ready for your hotkey.
          </span>
        </span>
      </div>

      <div className="h-px bg-neutral-900/[0.07] dark:bg-white/[0.07]" />

      <div className="flex items-start gap-3">
<Switch label="Stay on top of fullscreen apps" on={stayOnTop} onChange={(next) => void toggleStayOnTop(next)} />
        <span>
          <span className="block">Stay on top of fullscreen apps</span>
          <span className="block text-xs text-neutral-500 dark:text-neutral-400">
            Keeps the quick-add panel above games and fullscreen video, even
            when they try to reclaim focus.
          </span>
        </span>
      </div>

      <div className="h-px bg-neutral-900/[0.07] dark:bg-white/[0.07]" />

      <div className="flex items-start gap-3">
<Switch label="Keep unsent text in the quick-add panel" on={keepDraft} onChange={(next) => void toggleKeepDraft(next)} />
        <span>
          <span className="block">Keep unsent text in the quick-add panel</span>
          <span className="block text-xs text-neutral-500 dark:text-neutral-400">
            Close the panel before adding the task and it is still there next
            time. Off: the panel opens empty. Adding a task always clears it.
          </span>
        </span>
      </div>

      {sharing && (
        <>
          <div className="h-px bg-neutral-900/[0.07] dark:bg-white/[0.07]" />

          <div>
            <div className="flex items-start gap-3">
              <Switch
                label="Share with other Windows accounts"
                on={linked}
                disabled={linking}
                onChange={(next) => {
                  if (next) void share();
                  else setLeaving((asking) => !asking);
                }}
              />
              <span className="min-w-0">
                <span className="flex items-center gap-1.5">
                  <UsersIcon className="text-[15px] text-neutral-400" />
                  Share with other Windows accounts
                </span>
                <span className="mt-0.5 block text-xs leading-relaxed text-neutral-500 dark:text-neutral-400">
                  Moves this account onto one shared task list in the PC&apos;s
                  Public folder, and copies your current tasks into it. Turn it
                  on in each Windows account you want to share with.
                </span>
              </span>
            </div>

            <Presence when={linked && leaving} motion="fold">
              <div className="pt-3">
                <div
                  role="group"
                  aria-labelledby="leave-sharing"
                  className="rounded-lg border border-neutral-900/10 p-3 dark:border-white/10"
                >
                  <p id="leave-sharing">Take the shared tasks with you?</p>
                  <p className="mt-0.5 text-xs leading-relaxed text-neutral-500 dark:text-neutral-400">
                    Copying adds every shared task to your own list, finished
                    ones too, with folders, notes and files. Without it you go
                    back to your own list without the tasks added while
                    sharing. Either way the shared list stays as it is.
                  </p>
                  <div className="mt-3 flex flex-wrap items-center gap-1.5">
                    <button
                      type="button"
                      disabled={linking}
                      onClick={() => void unshare(true)}
                      className="accent accent-hover rounded-md px-2.5 py-1 text-[12px] font-medium disabled:opacity-60"
                    >
                      {linking ? "Working…" : "Copy and stop sharing"}
                    </button>
                    <button
                      type="button"
                      disabled={linking}
                      onClick={() => void unshare(false)}
                      className="rounded-md px-2.5 py-1 text-[12px] text-neutral-600 hover:bg-neutral-100 disabled:opacity-60 dark:text-neutral-300 dark:hover:bg-neutral-800"
                    >
                      Stop without copying
                    </button>
                    <button
                      type="button"
                      disabled={linking}
                      onClick={() => setLeaving(false)}
                      className="rounded-md px-2.5 py-1 text-[12px] text-neutral-500 hover:bg-neutral-100 disabled:opacity-60 dark:text-neutral-400 dark:hover:bg-neutral-800"
                    >
                      Cancel
                    </button>
                  </div>
                </div>
              </div>
            </Presence>

            <p
              key={linkNote}
              role="status"
              className="fx-appear mt-2 text-xs leading-relaxed text-neutral-500 dark:text-neutral-400"
            >
              {linkNote ??
                (linked
                  ? "Changes from the other account appear within a few seconds while both are signed in."
                  : "Your tasks stay private to this Windows account.")}
            </p>

            {!linked && sharedList && (
              <button
                type="button"
                disabled={linking}
                onClick={() => void copyShared()}
                title="Adds the tasks from the shared list to your own. Nothing is deleted, and the shared list stays as it is."
                className="mt-2 rounded-md bg-neutral-100 px-2.5 py-1 text-[12px] text-neutral-600 hover:bg-neutral-200 disabled:opacity-50 dark:bg-neutral-800 dark:text-neutral-300 dark:hover:bg-neutral-700"
              >
                {linking ? "Working…" : "Copy tasks from the shared list"}
              </button>
            )}
          </div>
        </>
      )}

      <div className="h-px bg-neutral-900/[0.07] dark:bg-white/[0.07]" />

      <UpdatesSection />
    </div>
  );
}

/** Version, the daily update check switch, and a manual check. */
function UpdatesSection() {
  const [enabled, setEnabled] = useState(true);
  const [version, setVersion] = useState("");
  const [checking, setChecking] = useState(false);
  /** While an update downloads: percent, or -1 while the size is unknown. */
  const [installing, setInstalling] = useState<number | null>(null);
  const [installError, setInstallError] = useState<string | null>(null);
  const [result, setResult] = useState<
    | { kind: "newer"; latest: string; notes: ChangelogEntry[] }
    | { kind: "current" }
    | { kind: "error"; message: string }
    | null
  >(null);

  useEffect(() => {
    appVersion()
      .then(setVersion)
      .catch(() => setVersion(""));
    getSettings()
      .then((s) => setEnabled(s.checkUpdates))
      .catch(() => {});
  }, []);

  const install = async () => {
    setInstalling(-1);
    setInstallError(null);
    try {
      // Restarts the app when it is done, so this only returns on a failure.
      await installUpdate(setInstalling);
    } catch (err) {
      setInstallError(`${String(err)} You can still get it from the download page.`);
      setInstalling(null);
    }
  };

  const checkNow = async () => {
    setChecking(true);
    setResult(null);
    setInstallError(null);
    try {
      const info = await checkUpdate();
      setResult(
        info.newer && info.latest
          ? { kind: "newer", latest: info.latest, notes: missedEntries(info.missed) }
          : { kind: "current" },
      );
    } catch (err) {
      setResult({ kind: "error", message: String(err) });
    } finally {
      setChecking(false);
    }
  };

  return (
    <div className="space-y-3">
      <div className="flex items-start gap-3">
<Switch label="Check for updates" on={enabled} onChange={(next) => {
                            setEnabled(next);
              setCheckUpdates(next).catch((err) => {
                console.error("Failed to save the update check switch:", err);
                setEnabled(!next);
              });
            }} />
        <span>
          <span className="block">Check for updates</span>
          <span className="block text-xs text-neutral-500 dark:text-neutral-400">
            Once a day, asks GitHub for the newest version and what is new since
            yours. Nothing about you or your tasks is sent, and nothing is
            downloaded until you press Install.
          </span>
        </span>
      </div>

      <div className="flex flex-wrap items-center gap-3">
        <span className="text-xs text-neutral-500 dark:text-neutral-400">
          {version ? `Dash ${version}` : "Dash"}
        </span>
        <button
          type="button"
          onClick={() => void checkNow()}
          disabled={checking}
          className="rounded-md bg-neutral-100 px-2.5 py-1 text-[12px] text-neutral-600 hover:bg-neutral-200 disabled:opacity-50 dark:bg-neutral-800 dark:text-neutral-300 dark:hover:bg-neutral-700"
        >
          {checking ? "Checking…" : "Check now"}
        </button>
        {result?.kind === "current" && (
          <span className="fx-appear text-xs text-neutral-500 dark:text-neutral-400">
            You have the newest version.
          </span>
        )}
        {result?.kind === "newer" && (
          <span className="flex flex-wrap items-center gap-2 text-xs text-neutral-700 dark:text-neutral-200">
            Dash {result.latest} is out.
            <button
              type="button"
              onClick={() => void install()}
              disabled={installing !== null}
              className="accent accent-hover rounded-md px-2.5 py-1 text-[12px] font-medium disabled:opacity-60"
            >
              {installLabel(result.latest, installing)}
            </button>
            <button
              type="button"
              onClick={() => void openDownloadPage()}
              title="The release page on GitHub, to download the installer yourself"
              className="underline underline-offset-2"
            >
              Download page
            </button>
          </span>
        )}
        {installError && (
          <span className="w-full text-xs text-red-600 dark:text-red-400">{installError}</span>
        )}
        {result?.kind === "error" && (
          <span className="text-xs text-neutral-500 dark:text-neutral-400">
            {result.message}
          </span>
        )}
      </div>

      <Presence
        when={result?.kind === "newer" && result.notes.length > 0 ? result : null}
        motion="fold"
      >
        {(found) => (
        <section
          aria-labelledby="update-notes-title"
          className="rounded-lg border border-neutral-900/[0.08] px-3 py-2 text-[13px] dark:border-white/[0.08]"
        >
          <h3
            id="update-notes-title"
            className="font-medium text-neutral-900 dark:text-neutral-100"
          >
            {found.notes.length > 1 && version
              ? `What's new since ${version}`
              : `What's new in ${found.latest}`}
          </h3>
          <div className="tidy-scroll mt-2 max-h-80 overflow-y-auto pr-1">
            <ReleaseEntries entries={found.notes} />
          </div>
          <p className="mt-2 text-xs text-neutral-500 dark:text-neutral-400">
            Install downloads it from GitHub, checks it is signed by Dash,
            installs it and restarts Dash. Your tasks stay.
          </p>
        </section>
        )}
      </Presence>
    </div>
  );
}
