/** A button and what it opens: picking in it, clicking elsewhere, tabbing out or Escape closes it. */
import { useEffect, useRef, useState, type FocusEvent, type KeyboardEvent } from "react";

export function useMenu() {
  const [open, setOpen] = useState(false);
  /** Around the button and what it opens; takes `boxProps` too. */
  const box = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    const onPointer = (event: PointerEvent) => {
      if (!box.current?.contains(event.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", onPointer);
    return () => document.removeEventListener("pointerdown", onPointer);
  }, [open]);

  const boxProps = {
    "data-keeps-focus": open || undefined,
    onKeyDown: (event: KeyboardEvent) => {
      if (event.key !== "Escape" || !open) return;
      // Only the menu: a second Escape closes the drawer around it.
      event.stopPropagation();
      setOpen(false);
      button.current?.focus();
    },
    onBlur: (event: FocusEvent) => {
      if (event.relatedTarget && !box.current?.contains(event.relatedTarget)) setOpen(false);
    },
  };
  return { open, setOpen, box, button, boxProps };
}
