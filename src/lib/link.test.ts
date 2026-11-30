// Runs the real copy against two SQLite databases in memory: this account's
// own and the shared one. Only Tauri is replaced.

import { DatabaseSync } from "node:sqlite";
import { beforeEach, describe, expect, it, vi } from "vitest";

type Row = Record<string, unknown>;

const world = vi.hoisted(() => ({
  dbs: {} as Record<string, unknown>,
  linked: true,
  sharedExists: true,
  calls: [] as string[],
  copiedIds: [] as string[],
  fail: "" as "" | "files" | "insert",
}));

vi.mock("@tauri-apps/api/core", () => ({
  invoke: async (cmd: string, args?: { ids?: string[]; enabled?: boolean }) => {
    world.calls.push(cmd);
    switch (cmd) {
      case "shared_list_url":
        return world.sharedExists ? "shared" : null;
      case "private_db_url":
        return "mine";
      case "copy_shared_attachments":
        if (world.fail === "files") throw "Couldn't copy a file: disk full";
        world.copiedIds = args?.ids ?? [];
        return null;
      case "set_linked":
        world.linked = !!args?.enabled;
        return world.linked ? "shared" : "mine";
      default:
        throw new Error(`unexpected command ${cmd}`);
    }
  },
}));

vi.mock("@tauri-apps/api/event", () => ({
  emit: async (name: string) => {
    world.calls.push(name);
  },
  listen: async () => () => {},
}));

vi.mock("@tauri-apps/plugin-sql", () => ({
  default: {
    load: async (url: string) => {
      const db = world.dbs[url] as DatabaseSync;
      const run = (sql: string, values: unknown[] = []) => {
        const named = Object.fromEntries(values.map((v, i) => [String(i + 1), v]));
        const statement = db.prepare(sql.replace(/\$(\d+)/g, "?$1"));
        return { statement, args: (values.length ? [named] : []) as never[] };
      };
      return {
        select: async (sql: string, values?: unknown[]) => {
          const { statement, args } = run(sql, values);
          return statement.all(...args);
        },
        execute: async (sql: string, values?: unknown[]) => {
          if (url === "shared" && world.linked === false) {
            throw new Error("the shared list must only be read");
          }
          if (world.fail === "insert" && values?.[0] === "Second") {
            throw new Error("database is locked");
          }
          const { statement, args } = run(sql, values);
          return { lastInsertId: Number(statement.run(...args).lastInsertRowid) };
        },
      };
    },
  },
}));

import { copySharedTasks, startSharing, stopSharing } from "./link";

// The schema after all of lib.rs's migrations.
function newDb(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE tasks (
      id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT NOT NULL, due_date TEXT,
      completed INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL DEFAULT (datetime('now')),
      updated_at TEXT NOT NULL DEFAULT (datetime('now')),
      folder_id INTEGER, notes TEXT NOT NULL DEFAULT '',
      attachments TEXT NOT NULL DEFAULT '[]');
    CREATE TABLE folders (
      id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL,
      created_at TEXT NOT NULL DEFAULT (datetime('now')));
  `);
  return db;
}

let mine: DatabaseSync;
let shared: DatabaseSync;

interface Seed {
  title: string;
  created: string;
  updated?: string;
  due?: string | null;
  done?: boolean;
  folder?: number | null;
  notes?: string;
  files?: string;
}

function seed(db: DatabaseSync, t: Seed) {
  db.prepare(
    `INSERT INTO tasks (title, due_date, completed, folder_id, notes, attachments, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    t.title,
    t.due ?? null,
    t.done ? 1 : 0,
    t.folder ?? null,
    t.notes ?? "",
    t.files ?? "[]",
    t.created,
    t.updated ?? t.created,
  );
}

const all = (db: DatabaseSync) =>
  (
    db
      .prepare(
        `SELECT t.title, t.due_date, t.completed, t.notes, t.attachments, t.created_at, t.updated_at, f.name AS folder
         FROM tasks t LEFT JOIN folders f ON f.id = t.folder_id ORDER BY t.id`,
      )
      .all() as Row[]
  ).map((r) => ({ ...r }));
const titles = (db: DatabaseSync) => all(db).map((t) => t.title);

const T1 = "2026-07-01 10:00:00";
const T2 = "2026-08-24 10:00:00";
const T3 = "2026-11-30 10:00:00";

beforeEach(() => {
  mine = newDb();
  shared = newDb();
  Object.assign(world, {
    dbs: { mine, shared },
    linked: true,
    sharedExists: true,
    calls: [],
    copiedIds: [],
    fail: "",
  });
});

describe("stopping sharing with a copy", () => {
  it("brings tasks over as they are, with folder, notes, files and dates", async () => {
    // The same folder has another id in each database.
    mine.exec("INSERT INTO folders (name) VALUES ('Home'), ('school')");
    shared.exec("INSERT INTO folders (name) VALUES ('School'), ('Work')");
    const files = '[{"id":"17-0","name":"plan.pdf","size":3}]';
    seed(shared, { title: "Worksheet", created: T2, updated: T3, due: "2026-12-01", folder: 1, notes: "Read it", files });
    seed(shared, { title: "Report", created: T2, done: true, folder: 2 });
    const before = all(shared);

    expect(await stopSharing(true)).toEqual({ added: 2, updated: 0 });

    expect(all(mine)).toEqual([
      { title: "Worksheet", due_date: "2026-12-01", completed: 0, notes: "Read it", attachments: files, created_at: T2, updated_at: T3, folder: "school" },
      { title: "Report", due_date: null, completed: 1, notes: "", attachments: "[]", created_at: T2, updated_at: T2, folder: "Work" },
    ]);
    expect(world.copiedIds).toEqual(["17-0"]);
    expect(world.linked).toBe(false);
    expect(all(shared)).toEqual(before);
  });

  it("copies first, and only then stops sharing", async () => {
    seed(shared, { title: "First", created: T2 });
    await stopSharing(true);
    const order = world.calls.filter((c) =>
      ["copy_shared_attachments", "set_linked", "db-changed"].includes(c),
    );
    expect(order).toEqual(["copy_shared_attachments", "set_linked", "db-changed"]);
  });

  it("updates a task to the newer version, and never to an older one", async () => {
    seed(mine, { title: "Old here", created: T1, notes: "old" });
    seed(shared, { title: "Old here", created: T1, updated: T3, done: true, notes: "new", due: "2026-12-04" });
    seed(mine, { title: "New here", created: T1, updated: T3, notes: "mine" });
    seed(shared, { title: "New here", created: T1, updated: T2, notes: "theirs" });

    expect(await stopSharing(true)).toEqual({ added: 0, updated: 1 });
    expect(all(mine)).toMatchObject([
      { title: "Old here", completed: 1, notes: "new", due_date: "2026-12-04", updated_at: T3 },
      { title: "New here", notes: "mine", updated_at: T3 },
    ]);
  });

  it("keeps tasks apart that only share a title and date", async () => {
    seed(mine, { title: "Buy milk", created: T1, done: true });
    seed(shared, { title: "Buy milk", created: T2 });
    // Twins made in the same second.
    seed(shared, { title: "Buy milk", created: T3 });
    seed(shared, { title: "Buy milk", created: T3 });

    expect(await stopSharing(true)).toEqual({ added: 3, updated: 0 });
    expect(all(mine).map((t) => [t.created_at, t.completed])).toEqual([
      [T1, 1],
      [T2, 0],
      [T3, 0],
      [T3, 0],
    ]);
  });

  it("deletes nothing this account had of its own", async () => {
    seed(mine, { title: "Only mine", created: T1 });
    await stopSharing(true);
    expect(titles(mine)).toEqual(["Only mine"]);
  });

  it.each(["files", "insert"] as const)("stays shared when copying fails (%s), and works the next time", async (fail) => {
    seed(shared, { title: "First", created: T2 });
    seed(shared, { title: "Second", created: T2 });
    seed(shared, { title: "Third", created: T2 });

    world.fail = fail;
    await expect(stopSharing(true)).rejects.toBeTruthy();
    expect(world.linked).toBe(true);
    expect(world.calls).not.toContain("set_linked");

    world.fail = "";
    await stopSharing(true);
    expect(titles(mine).sort()).toEqual(["First", "Second", "Third"]);
    expect(world.linked).toBe(false);
  });
});

describe("the other ways", () => {
  it("stopping without a copy leaves both lists alone", async () => {
    seed(mine, { title: "Only mine", created: T1 });
    seed(shared, { title: "Shared", created: T2 });
    expect(await stopSharing(false)).toBeNull();
    expect(titles(mine)).toEqual(["Only mine"]);
    expect(titles(shared)).toEqual(["Shared"]);
    expect(world.linked).toBe(false);
  });

  it("copies after sharing was already turned off, and a second time adds nothing", async () => {
    world.linked = false;
    seed(mine, { title: "Only mine", created: T1 });
    seed(shared, { title: "Shared", created: T2 });
    expect(await copySharedTasks()).toEqual({ added: 1, updated: 0 });
    expect(await copySharedTasks()).toEqual({ added: 0, updated: 0 });
    expect(titles(mine)).toEqual(["Only mine", "Shared"]);
    expect(world.calls).toContain("tasks-changed");
  });

  it("says so when there is no shared list, instead of creating one", async () => {
    world.linked = false;
    world.sharedExists = false;
    await expect(copySharedTasks()).rejects.toThrow("no shared list");
  });

  it("sharing again after a copy makes no doubles", async () => {
    shared.exec("INSERT INTO folders (name) VALUES ('Work')");
    seed(shared, { title: "Shared", created: T2, due: "2026-12-01", folder: 1 });
    await stopSharing(true);
    expect(await startSharing()).toBe(0);
    expect(titles(shared)).toEqual(["Shared"]);
    expect(world.linked).toBe(true);
  });
});
