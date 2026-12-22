/** A quiet button that copies text to the clipboard and says for a moment whether it worked. */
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
      <button type="button" className="quiet" aria-label={label} onClick={() => void copy()}>
        Copy
      </button>
      <span role="status" className={result === "failed" ? "error" : "muted"}>
        {result === "copied" ? "Copied" : result === "failed" ? "Couldn't copy" : ""}
      </span>
    </>
  );
}
