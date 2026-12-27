/**
 * The signed-in app's frame: one sidebar beside the page. From the top it
 * holds the logo, which goes home, the app's destinations, the open page's own
 * section (a campaign's sessions, the Drafting Table's plans), then Model and
 * the account menu.
 *
 * The page renders its section with `SidebarSection`, a portal, so the section
 * stays part of the page (its state, its unmounting) while it shows in the
 * sidebar. On a narrow screen the sidebar is a drawer opened from a slim top
 * bar. It is the same elements either way, shown or hidden by CSS: opening the
 * drawer or resizing the window never remounts the page, whose chat may have a
 * turn in flight.
 */
import { createContext, useContext, useEffect, useMemo, useRef, useState, type FocusEvent, type KeyboardEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Sprite } from "./Sprite.tsx";

/** Where the sidebar can go. */
export type Destination = "home" | "campaigns" | "oneshot" | "sources" | "model" | "data";

/** From this width the sidebar is always shown. Keep it the same as the media queries in `styles.css`. */
const WIDE = "(min-width: 48rem)";

interface ShellSlots {
  section: HTMLElement | null;
  status: HTMLElement | null;
  closeDrawer: () => void;
}

const Slots = createContext<ShellSlots>({ section: null, status: null, closeDrawer: () => {} });

/** The open page's own part of the sidebar. */
export function SidebarSection({ label, children }: { label: string; children: ReactNode }) {
  const { section } = useContext(Slots);
  return (
    section &&
    createPortal(
      <section className="sidebar-section" aria-label={label}>
        {children}
      </section>,
      section,
    )
  );
}

/** Shown in the narrow screen's top bar, for what the closed drawer would hide. */
export function TopBarStatus({ children }: { children: ReactNode }) {
  const { status } = useContext(Slots);
  return status && createPortal(children, status);
}

/** Puts the drawer away once something in it was picked; does nothing while the sidebar is always shown. */
export function useCloseDrawer(): () => void {
  return useContext(Slots).closeDrawer;
}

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
  const [section, setSection] = useState<HTMLElement | null>(null);
  const [status, setStatus] = useState<HTMLElement | null>(null);
  const sidebar = useRef<HTMLElement>(null);
  const openButton = useRef<HTMLButtonElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  const slots = useMemo<ShellSlots>(() => ({ section, status, closeDrawer: () => setOpen(false) }), [section, status]);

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
    // A campaign is inside Campaigns, and a page with its own section marks its place there: both quieter.
    const inside = (to === "campaigns" && place === "campaign") || (to === "oneshot" && place === "oneshot");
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
    <Slots value={slots}>
      <div className={["shell", open && "drawer-open", arriving && "arriving"].filter(Boolean).join(" ")}>
        <div className="topbar" inert={open}>
          <button ref={openButton} type="button" className="icon" aria-label="Open menu" aria-expanded={open} aria-controls="sidebar" onClick={() => setOpen(true)}>
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <path d="M4 6h16M4 12h16M4 18h16" />
            </svg>
          </button>
          {logo(<Sprite name="candle" />)}
          <span className="topbar-status" ref={setStatus} />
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
          <div className="sidebar-page" ref={setSection} />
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
    </Slots>
  );
}

/** Who is signed in; opens the rarely used items above it. Picking one, clicking elsewhere, or Escape closes it. */
function AccountMenu({ account, inside, children }: { account: string; /** The page shown is one of its items. */ inside: boolean; children: ReactNode }) {
  const [open, setOpen] = useState(false);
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

  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key !== "Escape" || !open) return;
    // Only the menu: a second Escape closes the drawer around it.
    event.stopPropagation();
    setOpen(false);
    button.current?.focus();
  };
  const onBlur = (event: FocusEvent) => {
    if (event.relatedTarget && !box.current?.contains(event.relatedTarget)) setOpen(false);
  };

  return (
    <div className="account" ref={box} onKeyDown={onKeyDown} onBlur={onBlur}>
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
