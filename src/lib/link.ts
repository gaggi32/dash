import { invoke } from "@tauri-apps/api/core";
import Database from "@tauri-apps/plugin-sql";
import { parseAttachments } from "./attachments";
import { planCopy, type StoredTask } from "./copyPlan";
import { reopen } from "./db";
import { notifyChange, notifyDbChanged } from "./events";

/**
 * Linking Windows accounts.
 *
 * Each Windows account normally gets its own database under its own AppData.
 * Linking points this account at one shared file under %PUBLIC%\Dash instead,
 * which every local account can write to without elevation, and copies this
 * account's existing tasks into it.
 *
 * Rust owns the decision (see `db_url` / `set_linked` in src-tauri/src/lib.rs);
 * this module only handles copying the data: into the shared list when linking
 * and, if wanted, back out of it.
 */

const TASK_COLUMNS =
  "title, due_date, completed, folder_id, notes, attachments, created_at, updated_at";

interface FolderRow {
  id: number;
  name: string;
}

export function sharingSupported(): Promise<boolean> {
  return invoke<boolean>("sharing_supported");
}

export function isLinked(): Promise<boolean> {
  return invoke<boolean>("is_linked");
}

/**
 * Copy this account's private tasks and folders into the shared database.
 *
 * Idempotent on purpose: a task is skipped when the shared side already holds
 * one with the same title and due date, and a folder name is reused rather than
 * duplicated. Unlinking and re-linking later therefore doesn't pile up copies.
 */
async function mergePrivateInto(sharedUrl: string): Promise<number> {
  const privateUrl = await invoke<string>("private_db_url");
  if (privateUrl === sharedUrl) return 0;

  const from = await Database.load(privateUrl);
  const to = await Database.load(sharedUrl);

  const folderIn = await copyFolders(from, to);
  const tasks = await from.select<StoredTask[]>(`SELECT ${TASK_COLUMNS} FROM tasks`);

  let copied = 0;
  for (const t of tasks) {
    // `IS` rather than `=` so a NULL due date matches a NULL due date.
    const dupes = await to.select<{ n: number }[]>(
      "SELECT COUNT(*) AS n FROM tasks WHERE title = $1 AND due_date IS $2",
      [t.title, t.due_date],
    );
    if ((dupes[0]?.n ?? 0) > 0) continue;

    await addTask(to, t, folderIn(t.folder_id));
    copied++;
  }

  return copied;
}

/**
 * Make sure every folder in `from` is in `to` too, by name. Returns which
 * folder of `to` stands for one of `from`.
 */
async function copyFolders(
  from: Database,
  to: Database,
): Promise<(id: number | null) => number | null> {
  const theirs = await from.select<FolderRow[]>("SELECT id, name FROM folders");
  const mine = await to.select<FolderRow[]>("SELECT id, name FROM folders");
  const byName = new Map(mine.map((f) => [f.name.trim().toLowerCase(), f.id]));
  const remap = new Map<number, number>();

  for (const f of theirs) {
    const key = f.name.trim().toLowerCase();
    let id = byName.get(key);
    if (id === undefined) {
      const res = await to.execute("INSERT INTO folders (name) VALUES ($1)", [
        f.name,
      ]);
      id = Number(res.lastInsertId);
      byName.set(key, id);
    }
    remap.set(f.id, id);
  }
  return (id) => (id === null ? null : (remap.get(id) ?? null));
}

async function addTask(
  to: Database,
  t: StoredTask,
  folderId: number | null,
): Promise<void> {
  await to.execute(
    `INSERT INTO tasks (${TASK_COLUMNS}) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
    [
      t.title,
      t.due_date,
      t.completed,
      folderId,
      t.notes,
      t.attachments,
      t.created_at,
      t.updated_at,
    ],
  );
}

/** Whether there is a shared list on this PC. Doesn't open (or create) it. */
export async function hasSharedList(): Promise<boolean> {
  return (await invoke<string | null>("shared_list_url")) !== null;
}

/** How many of this account's own tasks a copy added and brought up to date. */
export interface Copied {
  added: number;
  updated: number;
}

/**
 * Copy the shared list (tasks, folders, notes and files) into this account's
 * own database. Only reads the shared one, deletes nothing (see `planCopy`),
 * and can be run again after stopping halfway: it goes on from there.
 */
async function copySharedToMine(): Promise<Copied> {
  const [sharedUrl, mineUrl] = await Promise.all([
    invoke<string | null>("shared_list_url"),
    invoke<string>("private_db_url"),
  ]);
  if (sharedUrl === null) throw new Error("There is no shared list on this PC.");

  const from = await Database.load(sharedUrl);
  const to = await Database.load(mineUrl);
  const shared = await from.select<StoredTask[]>(
    `SELECT ${TASK_COLUMNS} FROM tasks ORDER BY id`,
  );
  const mine = await to.select<(StoredTask & { id: number })[]>(
    `SELECT id, ${TASK_COLUMNS} FROM tasks ORDER BY id`,
  );
  const { add, update } = planCopy(mine, shared);

  // Files first, so no task ever names one this account doesn't have. Of all
  // the tasks, not only the new ones: an earlier copy may have stopped early.
  const ids = shared.flatMap((t) => parseAttachments(t.attachments).map((a) => a.id));
  await invoke<void>("copy_shared_attachments", { ids: [...new Set(ids)] });

  const folderIn = await copyFolders(from, to);
  for (const t of add) await addTask(to, t, folderIn(t.folder_id));
  for (const { id, from: t } of update) {
    await to.execute(
      `UPDATE tasks SET due_date = $1, completed = $2, folder_id = $3, notes = $4,
         attachments = $5, updated_at = $6 WHERE id = $7`,
      [
        t.due_date,
        t.completed,
        folderIn(t.folder_id),
        t.notes,
        t.attachments,
        t.updated_at,
        id,
      ],
    );
  }
  return { added: add.length, updated: update.length };
}

/** Both windows are holding a handle to the old file. */
async function switched(): Promise<void> {
  reopen();
  await notifyDbChanged();
}

/**
 * Link this account. Returns how many of its tasks were copied into the shared
 * database.
 */
export async function startSharing(): Promise<number> {
  const url = await invoke<string>("set_linked", { enabled: true });
  const copied = await mergePrivateInto(url);
  await switched();
  return copied;
}

/**
 * Unlink this account, which hands it back its own database. The shared one
 * stays as it is. With `copy`, the shared tasks are copied over first; if that
 * fails this throws with the account still linked, so nothing seems lost.
 */
export async function stopSharing(copy: boolean): Promise<Copied | null> {
  const copied = copy ? await copySharedToMine() : null;
  await invoke<string>("set_linked", { enabled: false });
  await switched();
  return copied;
}

/** The same copy for an account that has already stopped sharing. */
export async function copySharedTasks(): Promise<Copied> {
  try {
    return await copySharedToMine();
  } finally {
    await notifyChange();
  }
}
