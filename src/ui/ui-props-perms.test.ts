import { describe, expect, test } from "bun:test";
import { Box, Text } from "@opentui/core";
import { createTestRenderer, type TestRendererSetup } from "@opentui/core/testing";
import { mkdtempSync, writeFileSync, type Stats } from "node:fs";
import os from "node:os";
import path from "node:path";
import { defaultConfig } from "../config/config-schema";
import type { Theme } from "../config/config";
import { mountPermsEditor } from "./ui-props-perms";
import type { NodeLike } from "../lib/node-like";

const colors = defaultConfig.theme as Theme;

const collectText = (node: any, out: string[] = []): string[] => {
  const c = node?.content;
  if (typeof c === "string") out.push(c);
  else if (Array.isArray(c?.chunks)) out.push(c.chunks.map((x: any) => x?.text ?? "").join(""));
  const count = node?.getChildrenCount?.() ?? 0;
  for (let i = 0; i < count; i++) collectText(node.getChildren()[i], out);
  return out;
};

const mount = async (
  t: TestRendererSetup,
  targetPath: string,
  st: Stats,
): Promise<{ texts: string[]; iconSlots: number }> => {
  t.renderer.root.add(Box({ id: "tfm-perms-panel", width: 44, height: 14 }));
  await t.renderOnce();
  const panel = t.renderer.root.findDescendantById("tfm-perms-panel") as any;
  let seq = 0;
  let iconSlots = 0;
  const ctx: any = {
    byId: (id: string) => t.renderer.root.findDescendantById(id),
    setTextOnId: () => {},
    setOnId: () => {},
    openContextMenu: () => {},
    closeFileMenu: () => {},
    notify: () => {},
    uiStyle: () => "solid",
    colors: () => colors,
    makeIconSlot: (name: string) => {
      iconSlots++;
      const slotId = `slot-${seq++}`;
      return { el: Box({ id: slotId }), slotId, spec: { slotId, name } };
    },
    setPointer: () => {},
  };
  mountPermsEditor(ctx, {
    panel: panel as unknown as NodeLike,
    targetPath,
    st,
    isDirTarget: false,
    row: (label: string, value: string) => Text({ content: `${label} ${value}` }) as never,
    isCurrent: () => true,
  });
  await t.renderOnce();
  return { texts: collectText(panel), iconSlots };
};

const fakeStat = (isFile: boolean): Stats =>
  ({
    mode: 0o100644,
    uid: 501,
    gid: 20,
    isFile: () => isFile,
    isDirectory: () => false,
  }) as unknown as Stats;

describe("mountPermsEditor exec row gate", () => {
  test("FIFO-like stat (isFile false) over runnable bytes offers no execute row", async () => {
    const t = await createTestRenderer({ width: 60, height: 20 });
    try {
      const dir = mkdtempSync(path.join(os.tmpdir(), "tfm-perms-"));
      const target = path.join(dir, "prog.bin");
      writeFileSync(target, Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0, 0, 0, 0]));
      const { texts, iconSlots } = await mount(t, target, fakeStat(false));
      expect(texts.join("\n")).not.toContain("execute as program");
      expect(iconSlots).toBe(0);
    } finally {
      t.renderer.destroy();
    }
  });

  test("regular runnable file still offers the execute row (control)", async () => {
    const t = await createTestRenderer({ width: 60, height: 20 });
    try {
      const dir = mkdtempSync(path.join(os.tmpdir(), "tfm-perms-"));
      const target = path.join(dir, "prog.bin");
      writeFileSync(target, Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0, 0, 0, 0]));
      const { texts } = await mount(t, target, fakeStat(true));
      expect(texts.join("\n")).toContain("execute as program");
    } finally {
      t.renderer.destroy();
    }
  });
});
