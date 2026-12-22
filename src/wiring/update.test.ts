import { describe, expect, test } from "bun:test";
import pkg from "../../package.json";
import { REPO, type UpdateCheckCache } from "../app/update";
import { wireUpdate } from "./update";

const marker = {
  version: pkg.version,
  installDir: "/usr/local/bin",
  repo: REPO,
  method: "script",
};

const newer = "v9.9.9";

type Seen = {
  notified: string[];
  fetched: number;
  written: UpdateCheckCache[];
};

const settleUntil = async (cond: () => boolean): Promise<void> => {
  const deadline = Date.now() + 2000;
  while (!cond() && Date.now() < deadline) await new Promise((r) => setImmediate(r));
  expect(cond()).toBe(true);
};

const make = (
  opts: {
    check?: boolean;
    cache?: UpdateCheckCache | null;
    tag?: string | null;
    execPath?: string;
    marker?: unknown;
    confirm?: (message: string, yesLabel: string, onYes: () => void, danger?: boolean) => void;
    runSelfUpdate?: () => Promise<{
      code: number;
      outcome:
        | { kind: "updated"; from: string; to: string; tag: string; sidecarUpdated: boolean; warnings: string[] }
        | { kind: "current"; current: string }
        | { kind: "failed"; message: string };
    }>;
  } = {},
): { seen: Seen; ctl: ReturnType<typeof wireUpdate> } => {
  const seen: Seen = { notified: [], fetched: 0, written: [] };
  const ctl = wireUpdate({
    current: pkg.version,
    check: opts.check ?? true,
    execPath: opts.execPath ?? "/usr/local/bin/tfm",
    installDirResolved: "/usr/local/bin",
    marker: opts.marker !== undefined ? opts.marker : marker,
    now: () => 1_700_000_000_000,
    readCache: () => opts.cache ?? null,
    writeCache: (c) => {
      seen.written.push(c);
      return Promise.resolve();
    },
    latestTag: () => {
      seen.fetched++;
      return Promise.resolve("tag" in opts ? (opts.tag ?? null) : newer);
    },
    notify: (m) => {
      seen.notified.push(m);
    },
    ...(opts.confirm ? { confirm: opts.confirm } : {}),
    ...(opts.runSelfUpdate ? { runSelfUpdate: opts.runSelfUpdate as never } : {}),
  });
  return { seen, ctl };
};

describe("wireUpdate boot check", () => {
  test("[update] check off: no fetch, no toast", async () => {
    const { seen, ctl } = make({ check: false });
    await ctl.checkOnBoot();
    expect(seen.fetched).toBe(0);
    expect(seen.notified).toEqual([]);
  });

  test("not an install.sh copy (dev exec path): no fetch", async () => {
    const { seen, ctl } = make({ execPath: "/usr/local/bin/bun" });
    const s = await ctl.checkOnBoot();
    expect(seen.fetched).toBe(0);
    expect(seen.notified).toEqual([]);
    expect(s.kind).toBe("unavailable");
  });

  test("a check inside the 24h window is skipped", async () => {
    const { seen, ctl } = make({ cache: { at: 1_700_000_000_000 - 1000 } });
    await ctl.checkOnBoot();
    expect(seen.fetched).toBe(0);
  });

  test("a newer tag toasts once and is remembered as notifiedTag", async () => {
    const { seen, ctl } = make();
    await ctl.checkOnBoot();
    expect(seen.notified).toEqual(["tfm 9.9.9 is available · open About to install"]);
    expect(seen.written.at(-1)?.notifiedTag).toBe(newer);
    expect(seen.written.at(-1)?.tag).toBe(newer);
  });

  test("the notified tag is not toasted again", async () => {
    const { seen, ctl } = make({ cache: { at: 0, tag: newer, notifiedTag: newer } });
    await ctl.checkOnBoot();
    expect(seen.fetched).toBe(1);
    expect(seen.notified).toEqual([]);
    expect(seen.written.at(-1)?.notifiedTag).toBe(newer);
  });

  test("a current or older tag never toasts", async () => {
    const { seen, ctl } = make({ tag: `v${pkg.version}` });
    const s = await ctl.checkOnBoot();
    expect(seen.notified).toEqual([]);
    expect(seen.written.at(-1)?.tag).toBe(`v${pkg.version}`);
    expect(s.kind).toBe("current");
  });

  test("no reachable release is recorded without a toast", async () => {
    const { seen, ctl } = make({ tag: null });
    const s = await ctl.checkOnBoot();
    expect(seen.notified).toEqual([]);
    expect(seen.written.at(-1)?.at).toBe(1_700_000_000_000);
    expect(s.kind).toBe("unreachable");
  });
});

describe("wireUpdate in-app install", () => {
  test("activate checks GitHub, confirms, installs and reports success", async () => {
    let pendingYes: (() => void) | null = null;
    let confirmMessage = "";
    const seen: Seen = { notified: [], fetched: 0, written: [] };
    let statusAtConfirm = "";
    let ctl: ReturnType<typeof wireUpdate>;
    ctl = wireUpdate({
      current: pkg.version,
      check: false,
      execPath: "/usr/local/bin/tfm",
      installDirResolved: "/usr/local/bin",
      marker,
      now: () => 1_700_000_000_000,
      readCache: () => null,
      writeCache: (c) => {
        seen.written.push(c);
        return Promise.resolve();
      },
      latestTag: () => {
        seen.fetched++;
        return Promise.resolve(newer);
      },
      notify: (m) => {
        seen.notified.push(m);
      },
      confirm: (message, _yesLabel, onYes) => {
        confirmMessage = message;
        statusAtConfirm = ctl.status().kind;
        pendingYes = onYes;
      },
      runSelfUpdate: async () => ({
        code: 0,
        outcome: {
          kind: "updated",
          from: pkg.version,
          to: "9.9.9",
          tag: newer,
          sidecarUpdated: false,
          warnings: [],
        },
      }),
    });
    const activation = ctl.activate();
    await settleUntil(() => pendingYes !== null);
    expect(confirmMessage).toContain("9.9.9");
    expect(statusAtConfirm).toBe("available");
    pendingYes!();
    await settleUntil(() => ctl.status().kind === "installed");
    await activation;
    expect(seen.notified).toContain("tfm 9.9.9 installed · restart tfm to use it");
    expect(ctl.rowValue()).toContain("9.9.9 installed");
  });
});
