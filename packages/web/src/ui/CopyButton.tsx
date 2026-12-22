/** A clipboard icon that copies text to the clipboard and says for a moment whether it worked. */
import { useEffect, useRef, useState } from "react";

const RESULT_MS = 2000;

type Result = "copied" | "failed";

export function CopyButton({ text, label }: { text: string; label: string }) {
  const [result, setResult] = useState<Result | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      clearTimeout(timer.current);
    };
  }, []);

  const copy = async () => {
    let next: Result = "copied";
    try {
      // Throws when the browser refuses, or has no clipboard to offer (a page not served securely).
      await navigator.clipboard.writeText(text);
    } catch {
      next = "failed";
    }
    if (!mounted.current) return;
    setResult(next);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setResult(null), RESULT_MS);
  };

  return (
    <>
      <button type="button" className="icon quiet" aria-label={label} title={label} onClick={() => void copy()}>
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <path d="M9 5H7a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V7a2 2 0 0 0-2-2h-2M10 3h4a1 1 0 0 1 1 1v2a1 1 0 0 1-1 1h-4a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1z" />
        </svg>
      </button>
      <span role="status" className={result === "failed" ? "error" : "muted"}>
        {result === "copied" ? "Copied" : result === "failed" ? "Couldn't copy" : ""}
      </span>
    </>
  );
}
