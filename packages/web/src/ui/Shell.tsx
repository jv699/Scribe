/**
 * The signed-in app's frame: one sidebar beside the page, the same on every
 * page. From the top it holds the logo, which goes home, the app's
 * destinations, then Model and the account menu. What belongs to one page (a
 * campaign's sessions, the Drafting Table's plans) is on that page.
 *
 * On a narrow screen the sidebar is a drawer opened from a slim top bar. It is
 * the same elements either way, shown or hidden by CSS: opening the drawer or
 * resizing the window never remounts the page, whose chat may have a turn in
 * flight.
 */
import { useEffect, useRef, useState, type ReactNode } from "react";
import { useMenu } from "./menu.ts";
import { SourceLink } from "./SourceLink.tsx";
import { Sprite } from "./Sprite.tsx";

/** Where the sidebar can go. */
export type Destination = "home" | "campaigns" | "oneshot" | "sources" | "model" | "data";

/** From this width the sidebar is always shown. Keep it the same as the media queries in `styles.css`. */
const WIDE = "(min-width: 48rem)";

export interface ShellProps {
  /** Whose account this is: the handle, or the DID when the handle isn't known. */
  account: string;
  /** The page shown, or null while there is nowhere to go (the Space failed to open). */
  place: Destination | "campaign" | null;
  /** The app has just loaded, and nobody has gone anywhere yet: the stylesheet brings the page up out of the dark. */
  arriving: boolean;
  /** Everything is being deleted: stay put until it is known how that went. */
  disabled: boolean;
  onGo: (to: Destination) => void;
  onSignOut: () => void;
  children: ReactNode;
}

export function Shell({ account, place, arriving, disabled, onGo, onSignOut, children }: ShellProps) {
  const [open, setOpen] = useState(false);
  const sidebar = useRef<HTMLElement>(null);
  const openButton = useRef<HTMLButtonElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open) return;
    closeButton.current?.focus();
    const onKey = (event: globalThis.KeyboardEvent) => {
      if (event.key === "Escape") setOpen(false);
    };
    // A window made wide shows the sidebar anyway: nothing must stay inert behind it.
    const wide = window.matchMedia(WIDE);
    const onWide = () => wide.matches && setOpen(false);
    document.addEventListener("keydown", onKey);
    wide.addEventListener("change", onWide);
    return () => {
      document.removeEventListener("keydown", onKey);
      wide.removeEventListener("change", onWide);
      // Focus can't stay in a hidden drawer; a page that took it for itself (a chat's prompt) keeps it.
      const focused = document.activeElement;
      if (!focused || focused === document.body || sidebar.current?.contains(focused)) openButton.current?.focus();
    };
  }, [open]);

  const go = (to: Destination) => {
    setOpen(false);
    onGo(to);
  };
  /** The logo: the way home, once there is one. */
  const logo = (picture: ReactNode) => (
    <button type="button" className="logo" aria-label="Scribe home" aria-current={place === "home" ? "page" : undefined} disabled={disabled || place === null} onClick={() => go("home")}>
      {picture}
    </button>
  );
  const link = (to: Exclude<Destination, "home">, label: string) => {
    // A campaign is inside Campaigns: quieter.
    const inside = to === "campaigns" && place === "campaign";
    return (
      <li>
        <button
          type="button"
          className={inside ? "row inside" : "row"}
          aria-current={place === to ? "page" : inside ? "true" : undefined}
          disabled={disabled}
          onClick={() => go(to)}
        >
          {to !== "data" && <Sprite name={to} className="row-icon" />}
          {label}
        </button>
      </li>
    );
  };

  return (
    <div className={["shell", open && "drawer-open", arriving && "arriving"].filter(Boolean).join(" ")}>
      <div className="topbar" inert={open}>
        <button ref={openButton} type="button" className="icon" aria-label="Open menu" aria-expanded={open} aria-controls="sidebar" onClick={() => setOpen(true)}>
          <svg viewBox="0 0 24 24" aria-hidden="true">
            <path d="M4 6h16M4 12h16M4 18h16" />
          </svg>
        </button>
        {logo(<Sprite name="candle" />)}
      </div>
      <div className="backdrop" onClick={() => setOpen(false)} />
      <aside id="sidebar" className="sidebar" ref={sidebar} aria-label="Scribe">
        <div className="sidebar-head">
          {logo(<Sprite name="wordmark" scale={2} />)}
          <button ref={closeButton} type="button" className="icon close" aria-label="Close menu" onClick={() => setOpen(false)}>
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <path d="M6 6l12 12M18 6L6 18" />
            </svg>
          </button>
        </div>
        {place !== null && (
          <nav aria-label="Scribe">
            <ul className="rows">
              {link("campaigns", "Campaigns")}
              {link("oneshot", "Drafting Table")}
              {link("sources", "Sources")}
            </ul>
          </nav>
        )}
        <div className="sidebar-foot">
          {place !== null && <ul className="rows">{link("model", "Model")}</ul>}
          <AccountMenu account={account} inside={place === "data"}>
            {place !== null && link("data", "Your data")}
            <li>
              {/* A new tab: leaving the app forgets its keys. */}
              <a className="row" href="/privacy" target="_blank" rel="noreferrer">
                Privacy
              </a>
            </li>
            <li>
              <SourceLink className="row" />
            </li>
            <li>
              <button
                type="button"
                className="row"
                disabled={disabled}
                onClick={() => {
                  setOpen(false);
                  onSignOut();
                }}
              >
                Sign out
              </button>
            </li>
          </AccountMenu>
        </div>
      </aside>
      <main inert={open}>{children}</main>
    </div>
  );
}

/** Who is signed in; opens the rarely used items above it. */
function AccountMenu({ account, inside, children }: { account: string; /** The page shown is one of its items. */ inside: boolean; children: ReactNode }) {
  const { open, setOpen, box, button, boxProps } = useMenu();
  return (
    <div className="account" ref={box} {...boxProps}>
      <button
        ref={button}
        type="button"
        className={inside ? "row inside account-button" : "row account-button"}
        aria-expanded={open}
        aria-controls={open ? "account-menu" : undefined}
        title={account}
        onClick={() => setOpen(!open)}
      >
        <span className="account-name">{account}</span>
        <svg viewBox="0 0 24 24" aria-hidden="true">
          <path d={open ? "M6 9l6 6 6-6" : "M6 15l6-6 6 6"} />
        </svg>
      </button>
      {/* After its button, though shown above it: Tab goes from the button into the menu. */}
      {open && (
        <ul id="account-menu" className="rows account-menu" onClick={() => setOpen(false)}>
          {children}
        </ul>
      )}
    </div>
  );
}
