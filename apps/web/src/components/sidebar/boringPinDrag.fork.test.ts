import { describe, expect, it } from "vite-plus/test";
import type { SortingStrategy } from "@dnd-kit/sortable";
import { createBoringSidebarSortingStrategy } from "./boringPinDrag";
import { createSidebarSortingStrategy } from "../Sidebar.drag";
import type { SidebarListItem } from "../Sidebar.logic";

const ROW_STEP = 81;

const threads: SidebarListItem[] = [
  { kind: "marker", marker: "pinned-header" },
  { kind: "thread", key: "p1", section: "pinned" },
  { kind: "thread", key: "p2", section: "pinned" },
  { kind: "thread", key: "p3", section: "pinned" },
  { kind: "marker", marker: "pinned-divider" },
  { kind: "thread", key: "a1", section: "active" },
  { kind: "thread", key: "a2", section: "active" },
];

const withGroup: SidebarListItem[] = [
  { kind: "marker", marker: "pinned-header" },
  { kind: "thread", key: "p1", section: "pinned" },
  { kind: "group", key: "heading", section: "pinned", group: "g" },
  { kind: "thread", key: "g1", section: "pinned", group: "g" },
  { kind: "thread", key: "g2", section: "pinned", group: "g" },
  { kind: "marker", marker: "pinned-divider" },
  { kind: "thread", key: "a1", section: "active" },
];

function transforms(items: readonly SidebarListItem[], activeIndex: number, overIndex: number) {
  let top = 0;
  const rects = items.map((item) => {
    // The boring sidebar hides the drag labels, so a marker has no height and cancels its gap.
    const height = item.kind === "marker" ? 0 : ROW_STEP - 1;
    const rect = { top, height, bottom: top + height, left: 0, right: 260, width: 260 };
    top += item.kind === "marker" ? 0 : ROW_STEP;
    return rect;
  });
  const strategy = createBoringSidebarSortingStrategy(
    items,
    createSidebarSortingStrategy({ items, settledOrder: [], settledExpanded: false }),
  );
  return items.map((_, index) =>
    strategy({
      activeIndex,
      overIndex,
      index,
      rects,
      activeNodeRect: rects[activeIndex]!,
    } satisfies Parameters<SortingStrategy>[0]),
  );
}

describe("boring sidebar pin dragging", () => {
  it("moves only pinned rows while a pinned row drags among them", () => {
    const moved = transforms(threads, 1, 3).map((transform) => transform?.y ?? null);
    expect(moved).toEqual([null, 0, -ROW_STEP, -ROW_STEP, null, null, null]);
  });

  it("moves a pinned group with its members", () => {
    const moved = transforms(withGroup, 2, 1).map((transform) => transform?.y ?? null);
    expect(moved).toEqual([null, 3 * ROW_STEP, 0, -ROW_STEP, -ROW_STEP, null, null]);
  });

  it("keeps folder rows in place when the pointer reaches them", () => {
    expect(transforms(threads, 1, 5).every((transform) => transform === null)).toBe(true);
  });
});
