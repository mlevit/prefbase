import { Toast } from "@base-ui/react/toast";
import type { ReactNode } from "react";
import { s } from "../strings.js";
import { Button } from "./Button.js";
import { CheckIcon, CloseIcon } from "./icons.js";

/** Holds the toasts. Wrap the app once. */
export function ToastProvider({ children }: { children: ReactNode }) {
  return (
    // One toast at a time: the newest replaces the one before (data-limited hides it), so the toast area keeps its
    // one-toast height, which the page's scroll padding and the phone's header leave room for.
    <Toast.Provider timeout={4000} limit={1}>
      {children}
      <Toast.Portal>
        {/* Never over a sheet's buttons: at the top on a phone (the sheet comes from the bottom), at the bottom left
            on a wider screen (the sheet comes from the right). On a phone a one-line toast (50 px) fits inside the
            sticky header (56 px), so it never covers the page's own buttons. */}
        <Toast.Viewport aria-label={s.app.notifications} className="fixed top-1 left-1/2 z-50 flex w-[calc(100%-2rem)] max-w-sm -translate-x-1/2 flex-col items-stretch gap-2 outline-none sm:top-auto sm:bottom-6 sm:left-6 sm:translate-x-0">
          <ToastList />
        </Toast.Viewport>
      </Toast.Portal>
    </Toast.Provider>
  );
}

function ToastList() {
  const { toasts } = Toast.useToastManager();
  return toasts.map((toast) => (
    <Toast.Root
      key={toast.id}
      toast={toast}
      className="rounded-lg border border-border bg-surface text-fg data-limited:hidden transition-[opacity,translate] duration-200 motion-reduce:transition-none data-ending-style:-translate-y-2 data-ending-style:opacity-0 data-starting-style:-translate-y-2 data-starting-style:opacity-0 sm:data-ending-style:translate-y-2 sm:data-starting-style:translate-y-2"
    >
      <Toast.Content className="flex items-center gap-3 py-0.5 pr-1 pl-4 sm:py-1 sm:pr-2">
        <span className="text-success-soft-fg">
          <CheckIcon />
        </span>
        <Toast.Title className="min-w-0 flex-1 text-sm leading-5 font-medium break-words" />
        <Toast.Close
          render={
            <Button variant="ghost" size="icon" aria-label={s.common.close}>
              <CloseIcon />
            </Button>
          }
        />
      </Toast.Content>
    </Toast.Root>
  ));
}

/** Returns `toast(text)`: a short note that a save worked. */
export function useToast(): (title: string) => void {
  const manager = Toast.useToastManager();
  return (title: string) => {
    manager.add({ title });
  };
}
