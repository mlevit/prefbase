import { Dialog } from "@base-ui/react/dialog";
import type { ReactElement, ReactNode } from "react";
import { s } from "../strings.js";
import { Button } from "./Button.js";
import { CloseIcon } from "./icons.js";

/**
 * A panel for a form: from the bottom on a phone, from the right on a wider screen. It is a Base UI Dialog, so it
 * traps focus, closes on Escape, and returns focus to `trigger` when it closes.
 * Put a `<form>` with `SheetBody` and `SheetFooter` inside, so the buttons stay in view while the body scrolls.
 */
export function Sheet({
  trigger,
  open,
  onOpenChange,
  title,
  description,
  wide = false,
  children,
}: {
  trigger: ReactElement;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description?: ReactNode;
  /** From `sm`, a panel up to 60 rem wide instead of 30 rem: for a sheet that holds code. */
  wide?: boolean;
  children: ReactNode;
}) {
  return (
    <Dialog.Root open={open} onOpenChange={(next) => onOpenChange(next)}>
      <Dialog.Trigger render={trigger} />
      <Dialog.Portal>
        <Dialog.Backdrop className="fixed inset-0 z-40 bg-overlay transition-opacity duration-200 motion-reduce:transition-none data-ending-style:opacity-0 data-starting-style:opacity-0" />
        <Dialog.Popup
          className={
            "fixed inset-x-0 bottom-0 z-40 flex max-h-[92dvh] flex-col rounded-t-2xl border-t border-border bg-surface text-fg " +
            "transition-transform duration-200 ease-out motion-reduce:transition-none " +
            "data-ending-style:translate-y-full data-starting-style:translate-y-full " +
            "sm:inset-y-0 sm:right-0 sm:left-auto sm:max-h-none sm:rounded-none sm:border-t-0 sm:border-l " +
            (wide ? "sm:w-[min(60rem,100vw)] " : "sm:w-[30rem] ") +
            "sm:data-ending-style:translate-x-full sm:data-ending-style:translate-y-0 sm:data-starting-style:translate-x-full sm:data-starting-style:translate-y-0"
          }
        >
          <div className="flex items-start justify-between gap-4 border-b border-border px-5 py-4">
            {/* The title's first line (24 px) shares a centre line with the close button (36 px, or 44 px on touch). */}
            <div className="flex min-w-0 flex-col gap-1 pt-1.5 pointer-coarse:pt-2.5">
              <Dialog.Title className="text-lg leading-6 font-semibold">{title}</Dialog.Title>
              {description !== undefined && <Dialog.Description className="text-sm leading-5 text-muted">{description}</Dialog.Description>}
            </div>
            <Dialog.Close
              render={
                <Button variant="ghost" size="icon" aria-label={s.common.close} className="-mr-2">
                  <CloseIcon />
                </Button>
              }
            />
          </div>
          {children}
        </Dialog.Popup>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

/**
 * The scrolling part of a sheet. `data-scroll` marks it as a box meant to scroll (the UI audit allows it). A field that
 * takes focus scrolls fully into view, its ring clear of the edges (the scroll padding): the browser alone shows only
 * a text area's caret line.
 */
export function SheetBody({ children }: { children: ReactNode }) {
  return (
    <div
      data-scroll
      className="flex min-h-0 flex-1 scroll-py-4 flex-col gap-5 overflow-y-auto overscroll-contain px-5 py-5"
      onFocus={(e) => e.target.scrollIntoView?.({ block: "nearest" })}
    >
      {children}
    </div>
  );
}

/**
 * The buttons of a sheet: stacked and full width on a phone, in a row from the sm breakpoint. The primary button comes
 * last, so it is at the bottom on a phone and on the right on a wider screen, in the same order as the Tab key.
 */
export function SheetFooter({ children }: { children: ReactNode }) {
  return (
    <div className="flex flex-col gap-2 border-t border-border px-5 pt-4 pb-[max(1rem,env(safe-area-inset-bottom))] sm:flex-row sm:justify-end sm:pb-4 [&>*]:w-full sm:[&>*]:w-auto">
      {children}
    </div>
  );
}

/** A button that closes the sheet without saving. */
export function SheetCancel({ children = s.common.cancel }: { children?: ReactNode }) {
  return <Dialog.Close render={<Button>{children}</Button>} />;
}
