// @vitest-environment jsdom

import { act, fireEvent, render, renderHook, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useRef } from "react";
import { useRowCursor } from "@/hooks/use-row-cursor";
import { cleanupFrontendTest } from "@/test-utils/frontend";

const rows = [{ id: "first" }, { id: "second" }];

function CursorHarness({ onOpen, onStar, onCompare }: Record<"onOpen" | "onStar" | "onCompare", (row: typeof rows[number]) => void>) {
  const scopeRef = useRef<HTMLDivElement>(null);
  const cursor = useRowCursor({ rows, getRowId: (row) => row.id, scopeRef, onOpen, onToggleStar: onStar, onAddToCompare: onCompare });
  return (
    <div ref={scopeRef}>
      <div data-testid="row" tabIndex={0}>Row {cursor.cursorId}</div>
      {rows.map((r, i) => <div key={r.id} data-testid={`item-${r.id}`} {...cursor.getRowProps(i, r.id)}>{r.id}</div>)}
      <button><span data-testid="button-child">Next</span></button>
      <a href="#destination"><svg data-testid="link-icon" /></a>
      <input aria-label="Filter" />
      <div contentEditable suppressContentEditableWarning><span data-testid="editable-child">Edit</span></div>
      <div role="button" tabIndex={0}>Custom control</div>
    </div>
  );
}

afterEach(cleanupFrontendTest);

describe("useRowCursor keyboard ownership", () => {
  it.each(["ArrowUp", "k"])("moves %s from the bounded cursor after rows shrink", (key) => {
    const initialRows = Array.from({ length: 10 }, (_, id) => ({ id: String(id) }));
    const { result, rerender } = renderHook(({ rows }) => useRowCursor({ rows, getRowId: (row) => row.id }), {
      initialProps: { rows: initialRows },
    });
    act(() => result.current.activateCursorAtIndex(9));
    expect(result.current.activeCursorIndex).toBe(9);
    rerender({ rows: initialRows.slice(0, 2) });
    expect(result.current.activeCursorIndex).toBe(1);
    fireEvent.keyDown(window, { key });
    expect(result.current.activeCursorIndex).toBe(0);
  });

  it("preserves row navigation, open, star and compare shortcuts on a non-interactive row", () => {
    const onOpen = vi.fn(), onStar = vi.fn(), onCompare = vi.fn();
    render(<CursorHarness onOpen={onOpen} onStar={onStar} onCompare={onCompare} />);
    const row = screen.getByTestId("row");
    row.focus();
    for (const options of [{ ctrlKey: true }, { metaKey: true }, { altKey: true }]) {
      expect(fireEvent.keyDown(row, { key: "j", ...options })).toBe(true);
    }
    expect(row.textContent).toBe("Row first");
    for (const key of ["j", "Enter", "s", "c"]) expect(fireEvent.keyDown(row, { key, shiftKey: true })).toBe(false);
    for (const fn of [onOpen, onStar, onCompare]) expect(fn).toHaveBeenCalledExactlyOnceWith(rows[1]);
    fireEvent.keyDown(row, { key: "k" });
    fireEvent.keyDown(row, { key: "o" });
    expect(onOpen).toHaveBeenLastCalledWith(rows[0]);
  });

  it("scrolls keyboard-selected rows into view with block nearest without scrolling on hover", () => {
    const orig = HTMLElement.prototype.scrollIntoView;
    const scrollIntoView = vi.fn();
    HTMLElement.prototype.scrollIntoView = scrollIntoView;
    try {
      render(<CursorHarness onOpen={vi.fn()} onStar={vi.fn()} onCompare={vi.fn()} />);
      const row = screen.getByTestId("row");
      row.focus();
      fireEvent.keyDown(row, { key: "j" });
      expect(scrollIntoView).toHaveBeenCalledTimes(1);
      expect(scrollIntoView).toHaveBeenCalledWith({ block: "nearest" });
      expect(scrollIntoView.mock.instances[0]).toBe(screen.getByTestId("item-second"));
      scrollIntoView.mockClear();
      fireEvent.mouseEnter(screen.getByTestId("item-first"));
      expect(scrollIntoView).not.toHaveBeenCalled();
    } finally {
      HTMLElement.prototype.scrollIntoView = orig;
    }
  });

  it("does not cancel or act on keys from native controls, nested icons or editable ancestors", () => {
    const onOpen = vi.fn(), onStar = vi.fn(), onCompare = vi.fn();
    render(<CursorHarness onOpen={onOpen} onStar={onStar} onCompare={onCompare} />);
    const targets = [
      screen.getByTestId("button-child"), screen.getByTestId("link-icon"),
      screen.getByLabelText("Filter"), screen.getByTestId("editable-child"),
      screen.getByRole("button", { name: "Custom control" }),
    ];
    for (const target of targets) {
      (target.closest("button, a, input, [contenteditable], [role=button]") as HTMLElement).focus();
      for (const key of ["Enter", "j", "k", "s", "c", "o", "ArrowDown", "ArrowUp"]) {
        expect(fireEvent.keyDown(target, { key })).toBe(true);
      }
    }
    for (const fn of [onOpen, onStar, onCompare]) expect(fn).not.toHaveBeenCalled();
    expect(screen.getByTestId("row").textContent).toBe("Row first");
  });
});
