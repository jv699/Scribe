/** A clipboard icon that copies text to the clipboard. */
import { IconAction } from "./IconAction.tsx";

const CLIPBOARD =
  "M9 5H7a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2h-2M10 3h4a1 1 0 0 1 1 1v2a1 1 0 0 1-1 1h-4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1z";

export function CopyButton({ text, label }: { text: string; label: string }) {
  return (
    <IconAction
      label={label}
      icon={CLIPBOARD}
      done="Copied"
      failed="Couldn't copy"
      // Throws when the browser refuses, or has no clipboard to offer (a page not served securely).
      run={() => navigator.clipboard.writeText(text)}
    />
  );
}
