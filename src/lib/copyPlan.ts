/**
 * What bringing the shared tasks into this account's own list has to do, kept
 * free of Tauri so it can be tested.
 *
 * Nothing may be lost, so this is stricter than the merge done when sharing is
 * turned on. Copies keep their creation time, so a task is the same one only
 * when that and the title match. Two tasks that merely share a title and due
 * date stay two. A task renamed while shared arrives as a new one, beside the
 * old name: a spare task is better than one overwritten by mistake.
 */

/** A task as either database stores it. */
export interface StoredTask {
  title: string;
  due_date: string | null;
  completed: number;
  folder_id: number | null;
  notes: string;
  attachments: string;
  created_at: string;
  updated_at: string;
}

export interface CopyPlan {
  /** Shared tasks this account doesn't have. */
  add: StoredTask[];
  /** This account's tasks (by id) that the shared list has a newer version of. */
  update: { id: number; from: StoredTask }[];
}

export function planCopy(
  mine: (StoredTask & { id: number })[],
  shared: StoredTask[],
): CopyPlan {
  const key = (t: StoredTask) => JSON.stringify([t.created_at, t.title]);
  const exact = (t: StoredTask) => JSON.stringify([t.created_at, t.title, t.due_date]);

  // Each of mine stands for at most one shared task, so real twins stay two.
  const left = new Set(mine);
  const matches = new Map<StoredTask, StoredTask & { id: number }>();
  for (const by of [exact, key]) {
    const waiting = new Map<string, (StoredTask & { id: number })[]>();
    for (const m of left) {
      const k = by(m);
      const same = waiting.get(k);
      if (same) same.push(m);
      else waiting.set(k, [m]);
    }
    for (const s of shared) {
      if (matches.has(s)) continue;
      const m = waiting.get(by(s))?.shift();
      if (!m) continue;
      matches.set(s, m);
      left.delete(m);
    }
  }

  const plan: CopyPlan = { add: [], update: [] };
  for (const s of shared) {
    const m = matches.get(s);
    if (!m) plan.add.push(s);
    // SQLite's "YYYY-MM-DD HH:MM:SS" sorts as text.
    else if (s.updated_at > m.updated_at) plan.update.push({ id: m.id, from: s });
  }
  return plan;
}
