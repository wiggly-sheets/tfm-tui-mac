// --- N-pane layout tree: pure data structure for splitting, closing,
// cycling, and computing geometry for arbitrary N-pane trees. ---

export type PaneId = string;
export type SplitOrientation = "v" | "h";

export type Rect = {
  x: number;
  y: number;
  w: number;
  h: number;
};

export type LeafPane = {
  kind: "leaf";
  id: PaneId;
  rect?: Rect;
};

// Session-only sizing for one split: the divider right after child
// `index - 1` keeps `pct` percent of the split on its left/top side. The pane
// tree is IN-MEMORY ONLY, so this rides the node and is never persisted.
export type SplitSizing = { index: number; pct: number };

export type SplitNode = {
  kind: "split";
  orientation: SplitOrientation;
  children: LayoutNode[];
  rect?: Rect;
  sizing?: SplitSizing;
};

export type LayoutNode = SplitNode | LeafPane;
export type LayoutTree = LayoutNode;

/**
 * Returns the default 2-pane tree (p0 and p1) side by side — an h-split,
 * matching the boot layout (p0 left, p1 right).
 */
export const defaultTree = (): SplitNode => ({
  kind: "split",
  orientation: "h",
  children: [
    { kind: "leaf", id: "p0" },
    { kind: "leaf", id: "p1" },
  ],
});

/**
 * Collects all leaf IDs in document order.
 */
export const leafIds = (tree: LayoutNode): PaneId[] => {
  if (tree.kind === "leaf") return [tree.id];
  const ids: PaneId[] = [];
  for (const child of tree.children) {
    ids.push(...leafIds(child));
  }
  return ids;
};

/**
 * Finds a leaf node by its PaneId.
 */
export const findLeaf = (tree: LayoutNode, id: PaneId): LeafPane | null => {
  if (tree.kind === "leaf") {
    return tree.id === id ? tree : null;
  }
  for (const child of tree.children) {
    const found = findLeaf(child, id);
    if (found) return found;
  }
  return null;
};

/**
 * Finds the parent SplitNode and child index for a given PaneId.
 */
export const findParent = (tree: LayoutNode, id: PaneId): { parent: SplitNode; index: number } | null => {
  if (tree.kind === "leaf") return null;
  for (let i = 0; i < tree.children.length; i++) {
    const child = tree.children[i];
    if (!child) continue;
    if (child.kind === "leaf" && child.id === id) {
      return { parent: tree, index: i };
    }
    const found = findParent(child, id);
    if (found) return found;
  }
  return null;
};

/**
 * Generates the next available PaneId (e.g. p0, p1, p2, ...).
 */
export const nextPaneId = (tree: LayoutNode): PaneId => {
  const ids = leafIds(tree);
  let maxIdx = -1;
  for (const id of ids) {
    const match = /^p(\d+)$/.exec(id);
    if (match) {
      const idx = Number(match[1]);
      if (!Number.isNaN(idx) && idx > maxIdx) maxIdx = idx;
    }
  }
  return `p${maxIdx + 1}`;
};

/**
 * Merges adjacent SplitNodes of the same orientation.
 */
export const mergeAdjacentSplits = (node: LayoutNode): LayoutNode => {
  if (node.kind === "leaf") return node;
  const mergedChildren: LayoutNode[] = [];
  // sizing.index names a child boundary; flattening a same-orientation child
  // turns one boundary into several, so the index must move to the SAME
  // boundary's new position or the ratio lands on an unrelated divider
  const sizing = node.sizing;
  let remapped = sizing?.index ?? 0;
  let expandedBefore = 0; // merged entries before the current child
  node.children.forEach((child, i) => {
    const normalizedChild = mergeAdjacentSplits(child);
    const expanded =
      normalizedChild.kind === "split" && normalizedChild.orientation === node.orientation
        ? normalizedChild.children
        : [normalizedChild];
    // compare against the ORIGINAL index: the remapped one may collide with a
    // later child's position and shift again
    if (sizing && i === sizing.index) remapped = expandedBefore;
    mergedChildren.push(...expanded);
    expandedBefore += expanded.length;
  });
  return {
    ...node,
    children: mergedChildren,
    ...(sizing ? { sizing: { ...sizing, index: remapped } } : {}),
  };
};

/**
 * Normalizes tree by collapsing single-child splits and merging adjacent same-orientation splits.
 */
export const normalizeTree = (node: LayoutNode): LayoutNode => {
  if (node.kind === "leaf") return node;

  const normalizedChildren: LayoutNode[] = [];
  for (const child of node.children) {
    const norm = normalizeTree(child);
    normalizedChildren.push(norm);
  }

  if (normalizedChildren.length === 1) {
    const only = normalizedChildren[0];
    return only ?? { ...node, children: normalizedChildren };
  }

  return mergeAdjacentSplits({
    ...node,
    children: normalizedChildren,
  });
};

/**
 * Splits the target leaf pane in the given orientation.
 * If target leaf does not exist, tree is returned unchanged.
 */
export const splitPane = (
  tree: LayoutTree,
  targetId: PaneId,
  orientation: SplitOrientation,
  newId?: PaneId,
): { tree: LayoutTree; newId: PaneId } => {
  const freshId = newId ?? nextPaneId(tree);

  const replaceInTree = (node: LayoutNode): LayoutNode => {
    if (node.kind === "leaf") {
      if (node.id === targetId) {
        return {
          kind: "split",
          orientation,
          children: [
            { kind: "leaf", id: targetId },
            { kind: "leaf", id: freshId },
          ],
        };
      }
      return node;
    }

    return {
      ...node,
      children: node.children.map(replaceInTree),
    };
  };

  const updated = replaceInTree(tree);
  const normalized = normalizeTree(updated);
  return { tree: normalized, newId: freshId };
};

/**
 * Closes the pane with the given ID.
 * Collapses 2-leaf trees to 1 leaf.
 * Does NOT allow empty trees (if only 1 leaf exists, closing is a no-op).
 */
export const closePane = (tree: LayoutTree, targetId: PaneId): LayoutTree => {
  const ids = leafIds(tree);
  if (ids.length <= 1) {
    return tree;
  }
  if (!ids.includes(targetId)) {
    return tree;
  }

  const removeLeaf = (node: LayoutNode): LayoutNode | null => {
    if (node.kind === "leaf") {
      return node.id === targetId ? null : node;
    }

    const remainingChildren: LayoutNode[] = [];
    let removedIndex = -1;
    node.children.forEach((child, i) => {
      const res = removeLeaf(child);
      if (res !== null) {
        remainingChildren.push(res);
      } else {
        removedIndex = i;
      }
    });

    if (remainingChildren.length === 0) return null;
    if (remainingChildren.length === 1) {
      const only = remainingChildren[0];
      return only ?? null;
    }

    // sizing.index names the boundary after child index-1: keep it aimed at
    // the same boundary after a sibling is removed. Removing a child before
    // the boundary shifts it left (dropping it when no child remains before
    // it — splitChildGrows would clamp index 0 back onto a different
    // divider), removing the child at the boundary drops it, and removing
    // one after it leaves the dragged pct untouched
    let sizing = node.sizing;
    if (sizing && removedIndex >= 0) {
      if (removedIndex < sizing.index) {
        sizing = sizing.index > 1 ? { ...sizing, index: sizing.index - 1 } : undefined;
      } else if (removedIndex === sizing.index) {
        sizing = undefined;
      }
    }

    return {
      ...node,
      children: remainingChildren,
      sizing,
    };
  };

  const result = removeLeaf(tree);
  if (!result) return tree;
  return normalizeTree(result);
};

/**
 * Cycles the active pane focus through leaves in document order.
 */
export const cyclePane = (tree: LayoutTree, currentActive: PaneId, delta: 1 | -1 = 1): PaneId => {
  const ids = leafIds(tree);
  if (ids.length === 0) return currentActive;
  const idx = ids.indexOf(currentActive);
  if (idx < 0) return ids[0] ?? currentActive;
  const nextIdx = (idx + delta + ids.length) % ids.length;
  return ids[nextIdx] ?? currentActive;
};

/**
 * Re-orients the split containing the active leaf (or root split if applicable).
 * Pure: the input tree is never mutated.
 */
export const moveActiveTo = (tree: LayoutTree, activeId: PaneId, orientation: SplitOrientation): LayoutTree => {
  const parentInfo = findParent(tree, activeId);
  if (parentInfo) {
    const replaceParent = (node: LayoutNode): LayoutNode => {
      if (node.kind === "leaf") return node;
      if (node === parentInfo.parent) return { ...node, orientation };
      return { ...node, children: node.children.map(replaceParent) };
    };
    return normalizeTree(replaceParent(tree));
  }
  if (tree.kind === "split") {
    return {
      ...tree,
      orientation,
    };
  }
  return tree;
};

/**
 * Pixel extents for one split's children over `total` cells.
 *
 * With a session sizing, the extents follow splitChildGrows — the SAME ratio
 * the rendered tree applies through flexGrow (src/wiring/panes.ts,
 * mouse-resize.ts), so after a divider drag the grid's column math matches the
 * pane on screen instead of the old even division. Remainder cells go to the
 * last child.
 *
 * Without a sizing (or with an unusable one), the historical even split
 * applies: every child keeps `floor`, the surplus divides evenly and the
 * remainder goes to the last child. When the area is too small for every
 * child to keep the floor, the first (count-1) children still keep it and the
 * LAST absorbs the shortfall (its rect may extend past the area edge — the
 * renderer clips).
 */
export const splitExtents = (split: SplitNode, total: number, floor: number): number[] => {
  const count = split.children.length;
  if (count === 0) return [];
  const grows = splitChildGrows(split);
  if (split.sizing && grows.every((g) => Number.isFinite(g) && g > 0)) {
    const sum = grows.reduce((a, b) => a + b, 0);
    // clamp: a tiny area would otherwise hand a child a zero/unpaintable size
    const out = grows.map((g) => Math.max(1, Math.floor((total * g) / sum)));
    let used = 0;
    for (let i = 0; i < count - 1; i++) used += out[i] ?? 0;
    out[count - 1] = Math.max(1, total - used);
    return out;
  }
  const surplus = total - floor * count;
  const base = surplus >= 0 ? Math.floor(surplus / count) : 0;
  const rem = surplus >= 0 ? surplus - base * count : surplus;
  return Array.from({ length: count }, (_, i) => Math.max(1, floor + base + (i === count - 1 ? rem : 0)));
};

/**
 * Computes geometry rects for all nodes in the tree:
 * a v-split divides height, an h-split divides width.
 * Remainder pixels are distributed to the last child.
 */
export const layoutGeometry = (tree: LayoutNode, rect: Rect): void => {
  tree.rect = { ...rect };
  if (tree.kind === "leaf") return;

  const vertical = tree.orientation === "v";
  // vertical splits divide height (each leaf keeps >= 3 rows), horizontal
  // ones divide width (>= 8 columns)
  const sizes = splitExtents(tree, vertical ? rect.h : rect.w, vertical ? 3 : 8);
  let cur = vertical ? rect.y : rect.x;

  tree.children.forEach((child, i) => {
    const size = sizes[i] ?? 1;
    const childRect: Rect = vertical
      ? { x: rect.x, y: cur, w: rect.w, h: size }
      : { x: cur, y: rect.y, w: size, h: rect.h };
    layoutGeometry(child, childRect);
    cur += size;
  });
};

/**
 * Computes each leaf's rect for a given area (layoutGeometry) and returns them
 * keyed by PaneId. The grid reads a leaf's width from here so N-pane column
 * math follows the same split rules as the rendered tree.
 */
export const leafRectsOf = (tree: LayoutNode, rect: Rect): Map<PaneId, Rect> => {
  layoutGeometry(tree, rect);
  const out = new Map<PaneId, Rect>();
  const walk = (node: LayoutNode): void => {
    if (node.kind === "leaf") {
      if (node.rect) out.set(node.id, node.rect);
      return;
    }
    for (const child of node.children) walk(child);
  };
  walk(tree);
  return out;
};

// --- Session split sizing + directional focus: pure helpers shared by the
// mouse-resize writers and the keymap's pane focus actions. ---

// Dividers in the order buildPaneTree (ui-boot-layout) creates them: depth
// first, one divider before every child after the first. `index` is the child
// boundary the divider sits on (1 = between children 0 and 1).
export type SplitDivider = { split: SplitNode; index: number };

export const splitDividers = (tree: LayoutNode): SplitDivider[] => {
  const out: SplitDivider[] = [];
  const walk = (node: LayoutNode): void => {
    if (node.kind === "leaf") return;
    node.children.forEach((child, i) => {
      if (i > 0) out.push({ split: node, index: i });
      walk(child);
    });
  };
  walk(tree);
  return out;
};

// flexGrow weights for a split's children. `sizing.index` is the boundary the
// user dragged; the children before it share `pct`, the rest share the
// remainder (proportional across the whole split, not just the first pair).
// No sizing = even shares, so a fresh/preset tree never inherits a ratio the
// user set on a different split.
export const splitChildGrows = (split: SplitNode): number[] => {
  const count = split.children.length;
  if (count === 0) return [];
  const sizing = split.sizing;
  if (!sizing) return Array.from({ length: count }, () => 100 / count);
  const index = Math.min(Math.max(1, sizing.index), count - 1);
  const before = index;
  const after = count - index;
  const pct = Math.min(Math.max(1, sizing.pct), 99);
  return Array.from({ length: count }, (_, i) => (i < before ? pct / before : (100 - pct) / after));
};

// Nearest pane whose rect center sits in the given direction from `from`'s
// center. Candidates must also overlap the source on the perpendicular axis
// (a full-height left pane has nothing "above"/"below" it just because the
// right column has a top/bottom half). Ties favor the least perpendicular
// drift. null = no pane that way (directional focus must not wrap).
export const paneInDirection = (
  rects: Map<PaneId, Rect>,
  from: PaneId,
  dir: "up" | "down" | "left" | "right",
): PaneId | null => {
  const src = rects.get(from);
  if (!src) return null;
  const cx = src.x + src.w / 2;
  const cy = src.y + src.h / 2;
  const dx = dir === "left" ? -1 : dir === "right" ? 1 : 0;
  const dy = dir === "up" ? -1 : dir === "down" ? 1 : 0;
  let best: PaneId | null = null;
  let bestScore = Number.POSITIVE_INFINITY;
  for (const [id, r] of rects) {
    if (id === from) continue;
    const rx = r.x + r.w / 2;
    const ry = r.y + r.h / 2;
    const along = dx !== 0 ? (rx - cx) * dx : (ry - cy) * dy;
    if (along <= 0) continue;
    // perpendicular overlap: shared edge (0 cells) does not count
    const overlap =
      dx !== 0
        ? Math.min(src.y + src.h, r.y + r.h) - Math.max(src.y, r.y)
        : Math.min(src.x + src.w, r.x + r.w) - Math.max(src.x, r.x);
    if (overlap <= 0) continue;
    const drift = dx !== 0 ? Math.abs(ry - cy) : Math.abs(rx - cx);
    const score = along + drift * 2;
    if (score < bestScore) {
      best = id;
      bestScore = score;
    }
  }
  return best;
};

// --- DOM id helpers: p0 and p1 keep their byte-identical legacy ids so the
// boot layout, retheme, hit-target and toolbar tests keep working. New leaves
// (p2, p3, …) get `tfm-<id>-` prefixed ids that share the same shape.

export const paneColId = (id: PaneId): string =>
  id === "p0" ? "tfm-pane-col-0" : id === "p1" ? "tfm-pane-col-1" : `tfm-pane-col-${id}`;

export const paneHostId = (id: PaneId): string =>
  id === "p0" ? "tfm-pane-0" : id === "p1" ? "tfm-pane-1" : `tfm-pane-${id}`;

export const scrollerId = (id: PaneId): string =>
  id === "p0" ? "tfm-scroll" : id === "p1" ? "tfm-scroll-2" : `tfm-scroll-${id}`;

// `tfm-p0-` / `tfm-p1-` — the toolbar, tabbar and crumb prefix shape
export const panePrefix = (id: PaneId): string => `tfm-${id}-`;

export const tilePrefix = (id: PaneId): string => `tfm-tile-${id}-`;

// Numeric index of a pane id ("p0" -> 0, "p12" -> 12); -1 for an id that is
// not the "p<digits>" shape nextPaneId mints.
export const paneIndexOf = (id: PaneId): number => {
  const m = /^p(\d+)$/.exec(id);
  return m ? Number(m[1]) : -1;
};

// Inverse of paneIndexOf: index -> PaneId. Total, so a caller holding an index
// (the legacy 0|1 tab-strip callbacks in ui-chrome) names a leaf without
// branching on 0 vs 1.
export const paneIdOf = (index: number): PaneId => `p${index}`;
