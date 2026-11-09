import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { buttonClass } from "../src/components/Button.js";
import { ConfirmDialog } from "../src/components/ConfirmDialog.js";
import { CONTROL, CONTROL_HEIGHT } from "../src/components/Field.js";
import { Key } from "../src/components/Key.js";
import { Pager } from "../src/components/Pager.js";
import { Sheet, SheetBody, SheetFooter } from "../src/components/Sheet.js";
import { Time } from "../src/components/Time.js";
import { navigate } from "../src/router.js";

// jsdom has no layout, so these check the contracts that the UI audit (scripts/audit.mjs) measures in a browser.

describe("sizes follow the pointer", () => {
  it("makes every button and one-line control 44 px high on a touch screen, and keeps the mouse sizes", () => {
    for (const size of ["md", "sm", "icon"] as const) expect(buttonClass("secondary", size)).toMatch(/pointer-coarse:(h|size)-11/);
    expect(buttonClass("secondary", "md")).toContain("h-9");
    expect(CONTROL_HEIGHT).toBe("h-9 pointer-coarse:h-11");
    // 16 px text on touch, so a phone does not zoom in on focus. The border has 3:1 contrast (the --input token).
    expect(CONTROL).toContain("pointer-coarse:text-base");
    expect(CONTROL).toContain("border-input");
    expect(`${buttonClass()} ${CONTROL}`).not.toMatch(/\bsm:h-/);
  });
});

describe("sheets and dialogs", () => {
  it("mark the sheet body as the box that scrolls, and keep the primary button last in a plain column", () => {
    render(
      <Sheet trigger={<button type="button">Open</button>} open onOpenChange={vi.fn()} title="A sheet">
        <SheetBody>
          <p>Body</p>
        </SheetBody>
        <SheetFooter>
          <button type="button">Cancel</button>
          <button type="button">Save</button>
        </SheetFooter>
      </Sheet>,
    );
    const body = screen.getByText("Body").parentElement;
    expect(body).toHaveAttribute("data-scroll");
    expect(body?.className).toContain("scroll-py-4");
    const footer = screen.getByRole("button", { name: "Save" }).parentElement;
    expect(footer?.className).toContain("flex-col");
    expect(footer?.className).not.toContain("flex-col-reverse");
  });

  it("keeps the confirm button last, in the same order as the Tab key", async () => {
    render(<ConfirmDialog trigger={<button type="button">Delete</button>} title="Delete?" body="Gone for good." confirmLabel="Delete it" onConfirm={vi.fn()} />);
    screen.getByRole("button", { name: "Delete" }).click();
    const confirm = await screen.findByRole("button", { name: "Delete it" });
    expect(confirm.parentElement?.className).not.toContain("flex-col-reverse");
    expect(confirm.parentElement?.lastElementChild).toBe(confirm);
  });
});

describe("small pieces", () => {
  it("lets a long key break after its separators, with nothing extra to copy", () => {
    const { container } = render(<Key>{"supervisors.pr_every@a/b"}</Key>);
    expect(container.textContent).toBe("supervisors.pr_every@a/b");
    expect(container.querySelectorAll("wbr")).toHaveLength(4);
  });

  it("gives a time its machine value and its local time with the zone on hover", () => {
    render(<Time at={Date.UTC(2026, 0, 2, 3, 4)} text={(when) => `Updated ${when}`} />);
    const time = screen.getByText(/^Updated /);
    expect(time.tagName).toBe("TIME");
    expect(time).toHaveAttribute("dateTime", "2026-01-02T03:04:00.000Z");
    expect(time.getAttribute("title")).toMatch(/(UTC|GMT|[A-Z]{2,5})([+-]\d+)?$/);
  });

  it("hides the pager button that cannot run", () => {
    const { rerender } = render(<Pager offset={0} count={50} next={50} limit={50} onChange={vi.fn()} />);
    expect(screen.queryByRole("button", { name: "Previous" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Next" })).toBeInTheDocument();
    rerender(<Pager offset={50} count={10} next={null} limit={50} onChange={vi.fn()} />);
    expect(screen.getByRole("button", { name: "Previous" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Next" })).not.toBeInTheDocument();
  });

  it("keeps the scroll position of the page it leaves, for Back", async () => {
    vi.spyOn(window, "scrollTo").mockImplementation(() => undefined);
    Object.defineProperty(window, "scrollY", { configurable: true, value: 640 });
    history.replaceState(null, "", "/projects/web");
    navigate("/projects/web/users");
    const popped = new Promise((resolve) => window.addEventListener("popstate", resolve, { once: true }));
    history.back();
    await popped;
    expect(location.pathname).toBe("/projects/web");
    expect(history.state).toEqual({ scrollY: 640 });
    Object.defineProperty(window, "scrollY", { configurable: true, value: 0 });
  });
});
