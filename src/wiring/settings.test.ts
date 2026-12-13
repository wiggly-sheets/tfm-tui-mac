import { describe, expect, test } from "bun:test";
import { makeBusyGuard, makePluginLifecycleOps } from "./settings";

// A promise the test resolves by hand, so "in flight" is deterministic —
// no sleeps racing the operation under test.
const gated = <T>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
};

// Drain queued microtasks (continuations of the fire-and-forget ops).
const drain = async (): Promise<void> => {
  await new Promise((r) => setTimeout(r, 0));
};

const makeHarness = (opts?: {
  update?: (args: { dir: string; name: string }) => Promise<string>;
  confirm?: (opts: { title: string; danger?: boolean }) => Promise<boolean>;
}) => {
  const seen = {
    updates: [] as string[],
    removes: [] as string[],
    confirms: 0,
    notifies: [] as string[],
    stickyOpened: 0,
    stickyClosed: 0,
    refreshed: 0,
  };
  const ops = makePluginLifecycleOps({
    guard: makeBusyGuard(),
    dir: () => "/plugins",
    update: (args) => {
      seen.updates.push(args.name);
      return (opts?.update ?? (async () => "ok"))(args);
    },
    remove: (_dir, name) => {
      seen.removes.push(name);
    },
    confirm: async (o) => {
      seen.confirms++;
      return (opts?.confirm ?? (async () => true))(o);
    },
    notify: (message, title) => {
      seen.notifies.push(title ? `${title}: ${message}` : message);
    },
    stickyProgress: () => {
      seen.stickyOpened++;
      return () => {
        seen.stickyClosed++;
      };
    },
    refresh: () => {
      seen.refreshed++;
    },
    log: () => {},
  });
  return { ops, seen };
};

describe("plugin lifecycle ops in-flight guard", () => {
  test("double update activation while the first is gated starts exactly one update, then a later update runs", async () => {
    const gate = gated<string>();
    const { ops, seen } = makeHarness({ update: () => gate.promise });

    ops.updateOne("demo");
    ops.updateOne("demo");
    expect(seen.updates).toEqual(["demo"]);
    expect(seen.stickyOpened).toBe(1);

    gate.resolve("v2");
    await drain();
    expect(seen.notifies).toEqual(["plugins: demo: v2"]);
    expect(seen.stickyClosed).toBe(1);
    expect(seen.refreshed).toBe(1);

    // guard cleared on settle: a later activation updates again
    ops.updateOne("demo");
    await drain();
    expect(seen.updates).toEqual(["demo", "demo"]);
    expect(seen.refreshed).toBe(2);
  });

  test("guard releases after a failed update so a retry runs", async () => {
    let calls = 0;
    const { ops, seen } = makeHarness({
      update: async () => {
        calls++;
        if (calls === 1) throw new Error("boom");
        return "ok";
      },
    });

    ops.updateOne("demo");
    await drain();
    expect(seen.notifies).toEqual(["plugins: boom"]);
    expect(seen.stickyClosed).toBe(1);
    expect(seen.refreshed).toBe(0);

    ops.updateOne("demo");
    await drain();
    expect(seen.updates).toEqual(["demo", "demo"]);
    expect(seen.notifies).toEqual(["plugins: boom", "plugins: demo: ok"]);
  });

  test("remove is a no-op while an update is in flight, and runs after it settles", async () => {
    const gate = gated<string>();
    const { ops, seen } = makeHarness({ update: () => gate.promise });

    ops.updateOne("demo");
    ops.removeOne("demo");
    expect(seen.confirms).toBe(0);
    expect(seen.removes).toEqual([]);

    gate.resolve("ok");
    await drain();

    ops.removeOne("demo");
    await drain();
    expect(seen.confirms).toBe(1);
    expect(seen.removes).toEqual(["demo"]);
    expect(seen.notifies).toContain("plugins: Removed demo");
  });

  test("update is a no-op while a remove confirm is open, and runs once the remove is cancelled", async () => {
    const gate = gated<boolean>();
    const { ops, seen } = makeHarness({ confirm: () => gate.promise });

    ops.removeOne("demo");
    ops.updateOne("demo");
    expect(seen.updates).toEqual([]);

    gate.resolve(false);
    await drain();
    expect(seen.removes).toEqual([]);

    ops.updateOne("demo");
    await drain();
    expect(seen.updates).toEqual(["demo"]);
  });
});
