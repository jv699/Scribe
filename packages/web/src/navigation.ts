/**
 * Where a signed-in user is, and the browser's history of it, with no React:
 * every screen has an address, so Back, Forward and a reload stay in the app.
 *
 * An address is a fragment (`#/campaigns/<id>/sessions/<id>`), which the browser
 * never sends to the site's host, and an id is a hash of a folder's name: the
 * browser's history outlives a sign-out, and mustn't tell the next person at a
 * shared computer what someone's campaigns are called.
 */
import { hash } from "./scene.ts";

/** The campaign views that can also be read beside a session's chat. */
export type BesidePane = "characters" | "story";
export type PaneName = BesidePane | "settings";

export type View =
  | { kind: "home" }
  | { kind: "campaigns"; creating?: boolean }
  /** A campaign's page, on its sessions or on `pane`; with `session`, that session's chat, and `pane` beside it. */
  | { kind: "campaign"; id: string; session?: string; pane?: PaneName }
  /** The Drafting Table: its conversation, the saved plans, or one of them. */
  | { kind: "oneshot"; plans?: boolean; plan?: string }
  | { kind: "sources" }
  | { kind: "model" }
  | { kind: "data" };

/**
 * What a campaign goes by in an address (its folder's name), a session (its
 * file's path: two devices can give out one number at the same moment), and a
 * saved plan (its slug).
 */
export const addressId = (name: string): string => hash(name).toString(36);

/** The address of a view; "" for home, the bare page. */
export function addressOf(view: View): string {
  const path = (...parts: (string | undefined)[]) => `#/${parts.filter((part) => part !== undefined).join("/")}`;
  switch (view.kind) {
    case "home":
      return "";
    case "campaigns":
      return view.creating ? path("campaigns", "new") : path("campaigns");
    case "campaign":
      return view.session === undefined
        ? path("campaigns", view.id, view.pane)
        : path("campaigns", view.id, "sessions", view.session, view.pane);
    case "oneshot":
      return view.plan !== undefined ? path("drafting-table", "plans", view.plan) : view.plans ? path("drafting-table", "plans") : path("drafting-table");
    default:
      return path(view.kind);
  }
}

/** The view at an address. Anything else (a sign-in coming back, a mistyped one) is home. */
export function viewAt(address: string): View {
  const home: View = { kind: "home" };
  if (!address.startsWith("#/")) return home;
  const [where, first, ...rest] = address.slice(2).split("/");
  if (where === "sources" || where === "model" || where === "data") return { kind: where };
  if (where === "drafting-table") {
    if (first !== "plans") return { kind: "oneshot" };
    return rest[0] ? { kind: "oneshot", plan: rest[0] } : { kind: "oneshot", plans: true };
  }
  if (where !== "campaigns") return home;
  if (!first) return { kind: "campaigns" };
  if (first === "new") return { kind: "campaigns", creating: true };
  if (rest[0] === "sessions" && rest[1]) {
    const pane = rest[2];
    return { kind: "campaign", id: first, session: rest[1], ...((pane === "characters" || pane === "story") && { pane }) };
  }
  const pane = rest[0];
  return { kind: "campaign", id: first, ...((pane === "characters" || pane === "story" || pane === "settings") && { pane }) };
}

/** Whether going from one to the other keeps the page itself, and its chat, mounted. */
export function samePage(from: View, to: View): boolean {
  return from.kind === to.kind && (from.kind !== "campaign" || to.kind !== "campaign" || from.id === to.id);
}

/**
 * How a move is kept in the history:
 * - `push`: Back returns from it.
 * - `replace`: Back mustn't return to what was here (it was deleted).
 * - `over`: opened over the page before it, as a panel or a form is. `close` then goes back to that page.
 * - `swap`: in the place of what is open over the page.
 * - `close`: like Back, when what is open was put `over` the page; else to the view given, in its place.
 */
export type Move = "push" | "replace" | "over" | "swap" | "close";

/** What Scribe keeps with each history entry: its place in the order, to undo a Back the user thought better of. */
interface Entry {
  scribe: number;
  over?: boolean;
}

export type HistoryWindow = {
  readonly location: Pick<Location, "hash" | "pathname" | "search">;
  readonly history: Pick<History, "state" | "pushState" | "replaceState" | "back" | "go">;
  addEventListener(type: "popstate", listener: () => void): void;
  removeEventListener(type: "popstate", listener: () => void): void;
};

export class AppHistory {
  /** The place, in the order, of the entry shown. */
  private at: number;
  /** Our own step back to where the user chose to stay is on its way. */
  private undoing = false;

  constructor(private readonly window: HistoryWindow) {
    this.at = this.entry()?.scribe ?? 0;
  }

  /** The view the address bar names now. */
  view(): View {
    return viewAt(this.window.location.hash);
  }

  /** Whether `close` is a step back here, which `listen` asks about. */
  closes(): boolean {
    return this.entry()?.over === true;
  }

  /** Put `view` in the address bar. False when that is left to a step back, which `listen` then hears of. */
  move(view: View, how: Move): boolean {
    const { history, location } = this.window;
    if (how === "close" && this.closes()) {
      history.back();
      return false;
    }
    const url = `${location.pathname}${location.search}${addressOf(view)}`;
    if (how === "push" || how === "over") {
      this.mark();
      this.at++;
      history.pushState(this.made(how === "over"), "", url);
    } else {
      history.replaceState(this.made(how === "swap" && this.closes()), "", url);
    }
    return true;
  }

  /**
   * Say which entry this is, where it doesn't say so itself: a fresh load's
   * doesn't, nor one whose state the sign-in library has replaced. Left at
   * that, a Back to it would count as something new, and be undone the wrong way.
   */
  mark(): void {
    if (!this.entry()) this.stamp();
  }

  /**
   * Hear of every Back, Forward and typed address. The browser has already
   * moved by then: when `allowed` says no, it is sent back where it was.
   */
  listen(allowed: (view: View) => boolean, show: (view: View) => void): () => void {
    this.mark();
    const onMove = () => {
      if (this.undoing) {
        this.undoing = false;
        return;
      }
      // One without a place is new: an address typed or followed on this page.
      const to = this.entry()?.scribe ?? this.at + 1;
      if (!this.entry()) this.stamp(to);
      const view = this.view();
      if (to === this.at || allowed(view)) {
        this.at = to;
        show(view);
        return;
      }
      this.undoing = true;
      this.window.history.go(this.at - to);
    };
    this.window.addEventListener("popstate", onMove);
    return () => this.window.removeEventListener("popstate", onMove);
  }

  private made(over: boolean): Entry {
    return { scribe: this.at, ...(over && { over }) };
  }

  private stamp(at = this.at): void {
    const { history, location } = this.window;
    history.replaceState({ scribe: at } satisfies Entry, "", `${location.pathname}${location.search}${location.hash}`);
  }

  private entry(): Entry | null {
    const state = this.window.history.state as Partial<Entry> | null;
    return typeof state?.scribe === "number" ? (state as Entry) : null;
  }
}
