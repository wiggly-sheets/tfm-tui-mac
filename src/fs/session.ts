import { mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { envOr } from "../lib/env";
import { RECENT_URI, STARRED_URI, isVirtualUri } from "./uri";
import { atomicWriteFile } from "./fsutil";
import type { Tab } from "../app/tabs";
import { paneIdOf, type PaneId } from "../app/layout";

// --- Session persistence: each pane's tab list survives restarts, plus which
// pane was focused. Pure read/write of the session document; the caller owns
// when to save and how to adopt the restored slots.
//
// The document carries every leaf of the pane TREE (p0..pN) as
// {id, tabs, activeTab} and the focused pane as a PaneId. The pane tree itself
// is in-memory only (sizes are not restored), so the reader returns every
// saved leaf keyed by id and the adopt path (app/nav) ensures a leaf exists
// for each saved id beyond the boot pair (p0/p1) before adopting its tabs.
//
// Legacy docs — the 2-tuple {panes:[left,right]} with a numeric activePane, the
// shared-tabs dual format ({tabs:[{panes:[left,right]}]}), the pre-dual-pane
// per-tab {history,histIdx}, and the old single {cwd} — all still read. ---

// $XDG_STATE_HOME is a user-set env var (like $HOME, $TMPDIR, $XDG_CONFIG_HOME):
// the process runs under the user's own account, so an attacker-controlled
// value is a user-controlled write target — trusted by design, not a
// privilege boundary. The same applies to TFM_DEBUG_LOG / TFM_CWD_FILE below.
export const sessionFile = (): string =>
  path.join(envOr("XDG_STATE_HOME", path.join(os.homedir(), ".local/state")), "tfm", "session.json");

export type PaneTabs = { tabs: Tab[]; activeTab: number };
// One pane in the document. `id` names its layout leaf; a caller still holding
// the legacy 2-tuple (no ids) leaves it out and the array index names the leaf.
export type SavedPane = PaneTabs & { id?: PaneId };
// The active pane arrives as a PaneId; a numeric 0|1 is the legacy form.
export type ActivePane = PaneId | 0 | 1;

// Every saved pane, in document order, keyed by leaf id; activePane is the
// saved focused leaf (first saved pane when the saved id is absent/stale).
export type RestoredSession = { panes: Array<SavedPane & { id: PaneId }>; activePane: PaneId };

// The document form: one entry per pane, id resolved.
const docPanes = (panes: readonly SavedPane[]): Required<SavedPane>[] =>
  panes.map((p, i) => ({ id: p.id ?? paneIdOf(i), tabs: p.tabs, activeTab: p.activeTab }));

const activeId = (a: ActivePane): PaneId => (typeof a === "number" ? paneIdOf(a) : a);

export const saveSession = async (panes: readonly SavedPane[], activePane: ActivePane): Promise<void> => {
  const file = sessionFile();
  await mkdir(path.dirname(file), { recursive: true });
  // tmp+rename: a crash/EDQUOT mid-write must not leave a truncated session
  await atomicWriteFile(file, JSON.stringify({ panes: docPanes(panes), activePane: activeId(activePane) }));
};

// synchronous final write for quit: process.exit() kills pending async IO,
// so the debounced save would lose the last navigation
export const saveSessionSync = (panes: readonly SavedPane[], activePane: ActivePane): void => {
  const file = sessionFile();
  mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmp, JSON.stringify({ panes: docPanes(panes), activePane: activeId(activePane) }));
  try {
    renameSync(tmp, file);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
};

// directory check shared with virtual places: recent/starred URIs are always
// "usable", other virtual URIs are not, real paths must be existing dirs
const usable = (p: string): boolean => {
  if (isVirtualUri(p)) return p === RECENT_URI || p === STARRED_URI;
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
};

const paneAt = (cwd: string): Tab => ({ history: [cwd], histIdx: 0 });

// filter a raw tab's history to usable dirs; null when nothing survives
const sanitizeTab = (raw: unknown): Tab | null => {
  const t = raw as { history?: unknown; histIdx?: unknown };
  const hist: string[] = Array.isArray(t?.history)
    ? t.history.filter((x: unknown) => typeof x === "string" && usable(x as string))
    : [];
  if (!hist.length) return null;
  return { history: hist, histIdx: Math.min(Math.max(0, (t.histIdx as number) | 0), hist.length - 1) };
};

const sanitizePaneTabs = (raw: unknown): PaneTabs | null => {
  const p = raw as { tabs?: unknown; activeTab?: unknown };
  if (!Array.isArray(p?.tabs)) return null;
  const tabs: Tab[] = [];
  for (const t of p.tabs) {
    const s = sanitizeTab(t);
    if (s) tabs.push(s);
  }
  if (!tabs.length) return null;
  return { tabs, activeTab: Math.min(Math.max(0, (p.activeTab as number) | 0), tabs.length - 1) };
};

// Parse + sanitize the session file. Returns null when there is nothing usable
// to restore — callers then keep their default tabs.
export const readRestoredSession = (): RestoredSession | null => {
  try {
    const doc = JSON.parse(readFileSync(sessionFile(), "utf8"));
    const rawActive: unknown = doc?.activePane;
    // a PaneId names its leaf; a legacy numeric 0|1 names p0/p1. Anything else
    // (missing/garbage) falls back to the first saved pane below.
    const wantActive: PaneId | null =
      typeof rawActive === "string" && rawActive ? rawActive : rawActive === 1 ? "p1" : rawActive === 0 ? "p0" : null;
    // numeric form for the legacy tabs formats, which only ever had two slots
    const activePane: 0 | 1 = wantActive === "p1" ? 1 : 0;

    // current format: one entry per pane, each naming its layout leaf. Entries
    // without an id are the legacy 2-tuple, numbered by position. No projection
    // onto p0/p1: every surviving leaf is returned keyed by id (first entry
    // claims a duplicated id), and the adopt path ensures leaves for p2+.
    if (Array.isArray(doc?.panes)) {
      const saved: Array<SavedPane & { id: PaneId }> = [];
      const claimed = new Set<PaneId>();
      doc.panes.forEach((raw: unknown, i: number) => {
        const t = sanitizePaneTabs(raw);
        if (!t) return;
        const rawId: unknown = (raw as { id?: unknown })?.id;
        const id: PaneId = typeof rawId === "string" && rawId ? rawId : paneIdOf(i);
        if (claimed.has(id)) return;
        claimed.add(id);
        saved.push({ ...t, id });
      });
      const first = saved[0];
      if (!first) return null;
      return { panes: saved, activePane: wantActive && claimed.has(wantActive) ? wantActive : first.id };
    }

    if (Array.isArray(doc?.tabs)) {
      const rawTabs = doc.tabs as Array<Record<string, unknown>>;
      const activeTab = Math.min(Math.max(0, doc.activeTab | 0), Math.max(0, rawTabs.length - 1));
      // shared-tabs dual format: each tab carried panes:[left,right] — split it
      const shared = rawTabs.some((t) => Array.isArray(t?.panes));
      if (shared) {
        const left: Tab[] = [];
        const right: Tab[] = [];
        for (const t of rawTabs) {
          const p = t.panes as unknown[];
          const a = sanitizeTab(p?.[0]);
          const b = sanitizeTab(p?.[1]);
          if (a) left.push(a);
          if (b) right.push(b);
        }
        return finishPanes(left, right, activeTab, activePane);
      }
      // pre-dual-pane format: one history per tab, both panes get a copy
      const only: Tab[] = [];
      for (const t of rawTabs) {
        const s = sanitizeTab(t);
        if (s) only.push(s);
      }
      return finishPanes(
        only,
        only.map((t) => ({ history: [...t.history], histIdx: t.histIdx })),
        activeTab,
        activePane,
      );
    }

    // legacy single-cwd session file
    const cwd = typeof doc?.cwd === "string" ? doc.cwd : "";
    if (cwd && cwd !== RECENT_URI && cwd !== STARRED_URI) {
      try {
        if (statSync(cwd).isDirectory()) {
          return {
            panes: [
              { id: "p0", tabs: [paneAt(cwd)], activeTab: 0 },
              { id: "p1", tabs: [paneAt(cwd)], activeTab: 0 },
            ],
            activePane: "p0",
          };
        }
      } catch {}
    }
  } catch {}
  return null;
};

// clamp + null out a pair of pane tab lists (both empty = nothing to restore)
const finishPanes = (left: Tab[], right: Tab[], activeTab: number, activePane: 0 | 1): RestoredSession | null => {
  if (!left.length && !right.length) return null;
  const base = left.length ? left : right;
  const mk = (tabs: Tab[]): PaneTabs => ({
    tabs: tabs.length ? tabs : base.map((t) => ({ history: [...t.history], histIdx: t.histIdx })),
    activeTab: Math.min(activeTab, (tabs.length ? tabs : base).length - 1),
  });
  return {
    panes: [
      { id: "p0", ...mk(left) },
      { id: "p1", ...mk(right) },
    ],
    activePane: paneIdOf(activePane),
  };
};
