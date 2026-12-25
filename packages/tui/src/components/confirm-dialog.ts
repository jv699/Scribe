import { TextRenderable, type CliRenderer } from "@opentui/core";
import { makeActionDialog } from "./action-dialog.ts";
import { theme } from "../theme.ts";

export interface ConfirmDialogOptions {
  width?: number;
  title: string;
  body?: string;
  confirmLabel: string;
  /** Default "Cancel". */
  cancelLabel?: string;
  onConfirm: () => void;
  onClose?: () => void;
  /** Defaults to false so Cancel holds initial focus. */
  focusConfirm?: boolean;
}

export function showConfirmDialog(renderer: CliRenderer, options: ConfirmDialogOptions): void {
  const dialog = makeActionDialog(renderer, {
    width: options.width ?? 54,
    ...(options.onClose ? { onClose: options.onClose } : {}),
  });

  dialog.content.add(
    new TextRenderable(renderer, {
      content: options.title,
      fg: theme.text,
      ...(options.body ? {} : { marginBottom: 1 }),
    }),
  );
  if (options.body) {
    dialog.content.add(
      new TextRenderable(renderer, { content: options.body, fg: theme.textMuted, marginBottom: 1 }),
    );
  }

  const addCancel = (): void => void dialog.addButton(options.cancelLabel ?? "Cancel", "ghost", () => dialog.close());
  const addConfirm = (): void =>
    void dialog.addButton(options.confirmLabel, "primary", () => {
      options.onConfirm();
      dialog.close();
    });

  if (options.focusConfirm) {
    addConfirm();
    addCancel();
  } else {
    addCancel();
    addConfirm();
  }
}

export interface QuitGuardOptions {
  /** Whether quitting now would lose something. */
  isDirty: () => boolean;
  /** What to ask, read as it opens; by default, about unsaved changes. */
  question?: () => { title: string; body: string; confirmLabel: string };
  /** Another dialog owns the keyboard; Ctrl+C then does nothing. */
  isBlocked?: () => boolean;
  /** The screen should stand its keys down while the dialog is up. */
  onOpen?: () => void;
  onClose?: () => void;
}

/**
 * Ctrl+C on a screen that would lose something (unsaved edits, runs going)
 * asks before quitting. A second Ctrl+C while it asks is the confirmation, the same
 * double press the chat uses.
 */
export function makeQuitGuard(
  renderer: CliRenderer,
  options: QuitGuardOptions,
): (quit: () => void) => "handled" | "quit" {
  let asking = false;
  return (quit) => {
    if (asking) return "quit";
    if (!options.isDirty()) return "quit";
    if (options.isBlocked?.()) return "handled";
    asking = true;
    options.onOpen?.();
    const { title, body, confirmLabel } = options.question?.() ?? {
      title: "Quit without saving?",
      body: "Your unsaved changes will be lost.",
      confirmLabel: "Quit",
    };
    showConfirmDialog(renderer, {
      title,
      body: `${body}\nPress Ctrl+C again to quit.`,
      confirmLabel,
      onConfirm: quit,
      onClose: () => {
        asking = false;
        options.onClose?.();
      },
    });
    return "handled";
  };
}
