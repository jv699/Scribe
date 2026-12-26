import { BoxRenderable, RenderableEvents, type CliRenderer, type KeyEvent, type Renderable } from "@opentui/core";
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
  /** The button that has the focus, or had it before something beneath took it. */
  let chosen: Renderable | null = null;

  function addButton(label: string, variant: "primary" | "ghost", action: () => void): Renderable {
    if (!buttonRowAdded) {
      dialog.content.add(buttonRow);
      buttonRowAdded = true;
    }
    const button = makeButton(renderer, { label, variant, onClick: action });
    if (buttons.length > 0) buttonRow.add(new BoxRenderable(renderer, { width: BUTTON_GAP }));
    buttonRow.add(button);
    buttons.push(button);
    button.on(RenderableEvents.FOCUSED, () => (chosen = button));
    if (buttons.length === 1) button.focus();
    return button;
  }

  const onKeypress = (key: KeyEvent): void => {
    if (key.name === "c" && key.ctrl) return;
    key.stopPropagation();
    if (key.name === "escape") {
      close();
      return;
    }
    // A screen beneath can take the focus by itself: one that finishes loading, or has a question.
    // The key then only brings it back, since no button showed as chosen.
    if (!chosen?.focused) {
      chosen?.focus();
      return;
    }
    // The button is after the listeners that mustn't hear the key, so it gets it from here.
    if (!tabWalk(renderer, buttons, key)) chosen.onKeyDown?.(key);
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
