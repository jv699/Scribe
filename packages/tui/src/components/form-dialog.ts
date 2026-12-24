import { TextRenderable, type BoxRenderable, type CliRenderer, type KeyEvent, type Renderable } from "@opentui/core";
import { errorMessage } from "@scribe/core/format.ts";
import { theme } from "../theme.ts";
import { makeDialog } from "./dialog.ts";
import { tabWalk } from "./ui.ts";

export interface FormDialogOptions {
  width: number;
  /** Read lazily, so callers can build their focus chain after the shell. */
  focusChain: () => readonly Renderable[];
  onCancel: () => void;
}

export interface FormDialogShell {
  layer: BoxRenderable;
  content: BoxRenderable;
  /** Why the form wasn't taken. The caller places it, above its buttons. */
  hint: TextRenderable;
  open(): void;
  close(): void;
  /** Close without submitting, unless what was submitted is still being saved. */
  cancel(): void;
  /**
   * Save the form and close it. A save that fails leaves it open, with what was
   * typed and the reason. Pressing again meanwhile does nothing.
   */
  submit(save: () => Promise<void>): void;
}

export function makeFormDialog(renderer: CliRenderer, options: FormDialogOptions): FormDialogShell {
  const dialog = makeDialog(renderer, { width: options.width });
  // As many rows as the reason takes: the store's can be longer than the form is wide.
  const hint = new TextRenderable(renderer, { content: "", fg: theme.danger, minHeight: 1, wrapMode: "word" });
  let isOpen = false;
  let saving = false;

  const onKeypress = (key: KeyEvent): void => {
    if (key.name === "escape") {
      key.preventDefault();
      cancel();
      return;
    }
    tabWalk(renderer, options.focusChain(), key);
  };

  function open(): void {
    if (isOpen) return;
    isOpen = true;
    hint.content = "";
    dialog.open();
    renderer.keyInput.on("keypress", onKeypress);
  }

  function close(): void {
    if (!isOpen) return;
    isOpen = false;
    renderer.keyInput.off("keypress", onKeypress);
    dialog.close();
  }

  function cancel(): void {
    if (saving) return;
    options.onCancel();
    close();
  }

  function submit(save: () => Promise<void>): void {
    if (saving) return;
    saving = true;
    hint.content = "";
    void save()
      .then(close, (error: unknown) => {
        // The owner may have closed it, and gone, in the meantime.
        if (isOpen) hint.content = errorMessage(error);
      })
      .finally(() => {
        saving = false;
      });
  }

  return { layer: dialog.layer, content: dialog.content, hint, open, close, cancel, submit };
}
