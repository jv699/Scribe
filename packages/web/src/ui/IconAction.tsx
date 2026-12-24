/** Quiet icon buttons: a plain one, and one that says for a moment whether what it did worked. */
import { useEffect, useRef, useState } from "react";

const RESULT_MS = 2000;

export interface IconButtonProps {
  label: string;
  /** The icon, as an SVG path in a 24×24 box. */
  icon: string;
  /** Red, for a button that deletes something. */
  danger?: boolean;
  disabled?: boolean;
  onClick: () => void;
}

export function IconButton({ label, icon, danger, disabled, onClick }: IconButtonProps) {
  return (
    <button
      type="button"
      className={danger ? "icon quiet danger" : "icon quiet"}
      aria-label={label}
      title={label}
      disabled={disabled}
      onClick={onClick}
    >
      <svg viewBox="0 0 24 24" aria-hidden="true">
        <path d={icon} />
      </svg>
    </button>
  );
}

export interface IconActionProps extends Pick<IconButtonProps, "label" | "icon"> {
  /** What to say after `run` returns, or after it throws. */
  done: string;
  failed: string;
  run: () => void | Promise<void>;
}

export function IconAction({ label, icon, done, failed, run }: IconActionProps) {
  const [result, setResult] = useState<"done" | "failed" | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      clearTimeout(timer.current);
    };
  }, []);

  const click = async () => {
    let next: "done" | "failed" = "done";
    try {
      await run();
    } catch {
      next = "failed";
    }
    if (!mounted.current) return;
    setResult(next);
    clearTimeout(timer.current);
    timer.current = setTimeout(() => setResult(null), RESULT_MS);
  };

  return (
    <span className="icon-action">
      <IconButton label={label} icon={icon} onClick={() => void click()} />
      <span role="status" className={result === "failed" ? "error" : "muted"}>
        {result === "done" ? done : result === "failed" ? failed : ""}
      </span>
    </span>
  );
}
