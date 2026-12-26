import { BoxRenderable, type CliRenderer, type KeyEvent, type Renderable } from "@opentui/core";
import { makeDialog } from "./dialog.ts";
import { BUTTON_GAP, makeButton, tabWalk } from "./ui.ts";

export interface ActionDialogOptions {
  width: number;
  onClose?: () => void;
}

export interface ActionDialog {
  content: BoxRenderable;
  /** The first button added receives initial focus; focus another through the one returned. */
  addButton(label: string, variant: "primary" | "ghost", action: () => void): Renderable;
  close(): void;
}

/**
 * While it is up every key is the dialog's: it hears them before anything else,
 * and the screen beneath, or a dialog it opened over, never does. Only Ctrl+C
 * goes on, to the app, which quits.
 */
export function makeActionDialog(renderer: CliRenderer, options: ActionDialogOptions): ActionDialog {
  const dialog = makeDialog(renderer, { width: options.width });
  renderer.root.add(dialog.layer);

  const buttonRow = new BoxRenderable(renderer, { flexDirection: "row" });
  const buttons: Renderable[] = [];
  let buttonRowAdded = false;

  function addButton(label: string, variant: "primary" | "ghost", action: () => void): Renderable {
    if (!buttonRowAdded) {
      dialog.content.add(buttonRow);
      buttonRowAdded = true;
    }
    const button = makeButton(renderer, { label, variant, onClick: action });
    if (buttons.length > 0) buttonRow.add(new BoxRenderable(renderer, { width: BUTTON_GAP }));
    buttonRow.add(button);
    buttons.push(button);
    if (buttons.length === 1) button.focus();
    return button;
  }

  const onKeypress = (key: KeyEvent): void => {
    if (key.name === "c" && key.ctrl) return;
    key.stopPropagation();
    if (key.name === "escape") close();
    // The focused button is after the listeners that mustn't hear the key, so it gets it from here.
    else if (!tabWalk(renderer, buttons, key)) buttons.find((button) => button.focused)?.onKeyDown?.(key);
  };

  let closed = false;
  function close(): void {
    if (closed) return;
    closed = true;
    renderer.keyInput.off("keypress", onKeypress);
    renderer.root.remove(dialog.layer);
    dialog.layer.destroyRecursively();
    options.onClose?.();
  }

  renderer.keyInput.prependListener("keypress", onKeypress);
  dialog.open();

  return { content: dialog.content, addButton, close };
}
