// --- In-app update checking and install: one controller shared by the daily
// startup check, the About row and the install action. Renderer-free: toasts,
// confirm dialog and repaint arrive as callbacks so the whole flow is testable
// headlessly. The verified download/swap lives in ../app/update-run. ---

import type { NotifyLevel } from "../lib/notify-level";
import pkg from "../../package.json";
import { fetchLatestTag, installDirOf, readInstallMarker, readUpdateCheck, writeUpdateCheck } from "../fs/update-feed";
import { runSelfUpdate, type SelfUpdateResult } from "../app/update-run";
import {
  installRefusalReason,
  isNewer,
  shouldCheck,
  updateRowActionable,
  updateRowValue,
  versionOf,
  type UpdateCheckCache,
  type UpdateStatus,
} from "../app/update";

export type UpdateWiringCtx = {
  current?: string;
  execPath?: string;
  installDirResolved?: string;
  marker?: unknown;
  check?: boolean;
  now?: () => number;
  latestTag?: () => Promise<string | null>;
  readCache?: () => UpdateCheckCache | null;
  writeCache?: (cache: UpdateCheckCache) => Promise<void>;
  runSelfUpdate?: typeof runSelfUpdate;
  notify: (message: string, title?: string, level?: NotifyLevel) => void;
  confirm?: (message: string, yesLabel: string, onYes: () => void, danger?: boolean) => unknown;
  repaint?: () => void;
};

type CheckMode = "boot" | "manual" | "activate";

export const wireUpdate = (ctx: UpdateWiringCtx) => {
  let current = ctx.current ?? pkg.version;
  const execPath = ctx.execPath ?? process.execPath;
  const now = ctx.now ?? (() => Date.now());
  const readCache = ctx.readCache ?? readUpdateCheck;
  const writeCache = ctx.writeCache ?? writeUpdateCheck;
  const fetchTag = ctx.latestTag ?? (() => fetchLatestTag());
  const runUpdate = ctx.runSelfUpdate ?? runSelfUpdate;

  const safeReadCache = (): UpdateCheckCache | null => {
    try {
      return readCache();
    } catch {
      return null;
    }
  };

  const refusalOf = (): string | null => {
    try {
      return installRefusalReason({
        marker: ctx.marker !== undefined ? ctx.marker : readInstallMarker(),
        execPath,
        installDirResolved: ctx.installDirResolved ?? installDirOf(execPath),
      });
    } catch {
      return "this copy cannot update itself";
    }
  };

  const statusFromCache = (cache: UpdateCheckCache | null): UpdateStatus | null => {
    if (!cache?.tag) return null;
    if (isNewer(cache.tag, current)) {
      return { kind: "available", current, latest: versionOf(cache.tag) };
    }
    return { kind: "current", current };
  };

  let status: UpdateStatus = (() => {
    const refusal = refusalOf();
    if (refusal) return { kind: "unavailable", reason: refusal };
    return statusFromCache(safeReadCache()) ?? { kind: "idle" };
  })();
  let inFlight: Promise<UpdateStatus> | null = null;
  let applying = false;
  let gen = 0;

  const publish = (s: UpdateStatus): UpdateStatus => {
    status = s;
    try {
      ctx.repaint?.();
    } catch {}
    return s;
  };

  const announce = (s: UpdateStatus): void => {
    try {
      if (s.kind === "available") {
        ctx.notify(`tfm ${s.latest} is available · open About to install`, "Update", "info");
      } else if (s.kind === "current") {
        ctx.notify(`tfm ${s.current} is up to date`, "Update", "info");
      } else if (s.kind === "unreachable") {
        ctx.notify("could not reach GitHub for updates", "Update", "error");
      } else if (s.kind === "unavailable") {
        ctx.notify(s.reason, "Update", "error");
      } else if (s.kind === "installed") {
        ctx.notify(`tfm ${s.latest} installed · restart tfm to use it`, "Update", "success");
      }
    } catch {}
  };

  const check = async (force: boolean, mode: CheckMode): Promise<UpdateStatus> => {
    if (inFlight) return inFlight;
    const refusal = refusalOf();
    if (refusal) {
      const s = publish({ kind: "unavailable", reason: refusal });
      if (mode === "manual") announce(s);
      return s;
    }
    const cache = safeReadCache();
    const fetched = force || !cache || shouldCheck(cache, now());
    if (!fetched) {
      const known = statusFromCache(cache);
      if (known) publish(known);
      if (mode === "manual") announce(status);
      return status;
    }
    const myGen = gen;
    if (mode === "manual") publish({ kind: "checking" });
    const runCheck = async (): Promise<UpdateStatus> => {
      const tag = await fetchTag();
      if (myGen !== gen) return status;
      let next: UpdateStatus;
      if (tag === null) next = { kind: "unreachable" };
      else if (isNewer(tag, current)) next = { kind: "available", current, latest: versionOf(tag) };
      else next = { kind: "current", current };
      const nextCache: UpdateCheckCache = { at: now() };
      if (tag) nextCache.tag = tag;
      if (cache?.notifiedTag) nextCache.notifiedTag = cache.notifiedTag;
      const newlyNotified =
        (mode === "boot" || mode === "activate" || mode === "manual") &&
        next.kind === "available" &&
        tag !== cache?.notifiedTag;
      if (newlyNotified && tag) nextCache.notifiedTag = tag;
      try {
        await writeCache(nextCache);
      } catch {}
      const s = publish(next);
      if (newlyNotified && mode === "boot") announce(s);
      return s;
    };
    let promise: Promise<UpdateStatus>;
    promise = runCheck().finally(() => {
      if (inFlight === promise) inFlight = null;
    });
    inFlight = promise;
    const s = await promise;
    if (mode === "manual" && myGen === gen) announce(s);
    return s;
  };

  const apply = async (latest: string): Promise<void> => {
    if (applying) return;
    applying = true;
    publish({ kind: "applying", latest });
    try {
      ctx.notify(`Updating tfm to ${latest}…`, "Update", "info");
    } catch {}
    let result: SelfUpdateResult;
    try {
      result = await runUpdate({ execPath, out: () => {}, err: () => {} });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      result = { code: 1, outcome: { kind: "failed", message } };
    }
    const outcome = result.outcome;
    if (outcome.kind === "updated") {
      current = outcome.to;
      publish({ kind: "installed", latest: outcome.to });
      announce(status);
    } else if (outcome.kind === "current") {
      publish({ kind: "current", current: outcome.current });
      announce(status);
    } else if (outcome.kind === "refused") {
      publish({ kind: "unavailable", reason: outcome.reason });
      announce(status);
    } else if (outcome.kind === "unreachable") {
      publish({ kind: "unreachable" });
      announce(status);
    } else {
      publish({ kind: "available", current, latest });
      try {
        ctx.notify(`Could not update tfm · ${outcome.message}`, "Update", "error");
      } catch {}
    }
    applying = false;
  };

  const ask = (latest: string): void => {
    const yes = (): void => {
      void apply(latest);
    };
    try {
      if (ctx.confirm) {
        ctx.confirm(`Update tfm ${current} → ${latest} now? Restart tfm after the update.`, "Update", yes, false);
      } else {
        yes();
      }
    } catch {
      try {
        ctx.notify("A newer tfm is available, run tfm --update in a terminal", "Update", "info");
      } catch {}
    }
  };

  const activate = async (): Promise<UpdateStatus> => {
    if (applying || status.kind === "installed") return status;
    if (status.kind === "available") {
      ask(status.latest);
      return status;
    }
    const s = await check(true, "activate");
    if (s.kind === "available") {
      ask(s.latest);
    } else {
      announce(s);
    }
    return s;
  };

  const checkOnBoot = (): Promise<UpdateStatus> => {
    if (ctx.check === false) return Promise.resolve(status);
    return check(false, "boot");
  };

  const stop = (): void => {
    gen++;
    inFlight = null;
  };

  // boot: fire-and-forget after the controller exists; nothing depends on it
  if (ctx.check !== false) void checkOnBoot().catch(() => {});

  return {
    status: (): UpdateStatus => status,
    rowValue: (): string => updateRowValue(status),
    actionable: (): boolean => updateRowActionable(status),
    checkNow: (): Promise<UpdateStatus> => check(true, "manual"),
    checkOnBoot,
    activate,
    applyUpdate: apply,
    stop,
  };
};

export type UpdateWiring = ReturnType<typeof wireUpdate>;
