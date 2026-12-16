import { TextRenderable, type CliRenderer } from "@opentui/core";
import { makeActionDialog } from "./action-dialog.ts";
import { theme } from "../theme.ts";
import { REASONING_EFFORTS, type ReasoningEffort } from "@scribe/core/provider/types.ts";

export interface EffortDialogOptions {
  current: ReasoningEffort | undefined;
  /** A level was picked (undefined is Default). Not called when the dialog is dismissed. */
  onPick: (effort: ReasoningEffort | undefined) => void;
  onClose?: () => void;
}

/** "high" → "High"; no effort → "Default". */
function effortLabel(effort: ReasoningEffort | undefined): string {
  return effort ? effort[0]!.toUpperCase() + effort.slice(1) : "Default";
}

/**
 * The /effort picker: one button per level, the current one highlighted and
 * focused, so Enter keeps it and Escape changes nothing.
 */
export function showEffortDialog(renderer: CliRenderer, options: EffortDialogOptions): void {
  const dialog = makeActionDialog(renderer, {
    width: 56,
    ...(options.onClose ? { onClose: options.onClose } : {}),
  });
  dialog.content.add(new TextRenderable(renderer, { content: "Reasoning effort", fg: theme.text }));
  dialog.content.add(
    new TextRenderable(renderer, {
      content:
        "How long the model thinks before answering. Higher is slower and costs more; " +
        "Default leaves it to the provider. Applies to every chat.",
      fg: theme.textMuted,
      wrapMode: "word",
      marginBottom: 1,
    }),
  );

  for (const effort of [undefined, ...REASONING_EFFORTS]) {
    const current = effort === options.current;
    const button = dialog.addButton(effortLabel(effort), current ? "primary" : "ghost", () => {
      options.onPick(effort);
      dialog.close();
    });
    if (current) button.focus();
  }
}
