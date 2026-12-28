import { describe, expect, test } from "bun:test";
import { addressId, addressOf, AppHistory, samePage, viewAt, type HistoryWindow, type View } from "../src/navigation.ts";

/** A browser tab's history: moves land later, as a real one's do, and only Back, Forward and `go` are heard of. */
function fakeWindow(start = "/") {
  const entries: { url: string; state: unknown }[] = [{ url: start, state: null }];
  let at = 0;
  const listeners = new Set<() => void>();
  const url = () => new URL(entries[at]!.url, "https://scribe.example");
  const go = (by: number) =>
    queueMicrotask(() => {
      if (!entries[at + by]) return;
      at += by;
      for (const listener of listeners) listener();
    });
  const window: HistoryWindow = {
    location: {
      get hash() {
        return url().hash;
      },
      get pathname() {
        return url().pathname;
      },
      get search() {
        return url().search;
      },
    },
    history: {
      get state() {
        return entries[at]!.state;
      },
      pushState: (state: unknown, _: string, to?: string | URL | null) => {
        entries.splice(++at, entries.length, { url: String(to), state });
      },
      replaceState: (state: unknown, _: string, to?: string | URL | null) => {
        entries[at] = { url: String(to ?? entries[at]!.url), state };
      },
      back: () => go(-1),
      go: (by = 0) => go(by),
    },
    addEventListener: (_, listener) => void listeners.add(listener),
    removeEventListener: (_, listener) => void listeners.delete(listener),
  };
  return {
    window,
    urls: () => entries.map((entry) => entry.url),
    here: () => entries[at]!.url,
    /** The user's own Back or Forward, once everything it sets off has settled. */
    press: async (by: number) => {
      go(by);
      await Bun.sleep(1);
    },
    /** An address typed over this one, or the sign-in library clearing its own. */
    type: async (to: string) => {
      entries.splice(++at, entries.length, { url: to, state: null });
      for (const listener of listeners) listener();
      await Bun.sleep(1);
    },
    forgetState: () => void (entries[at]!.state = null),
  };
}

const session = (id: string, pane?: "characters" | "story"): View => ({ kind: "campaign", id: "abc", session: id, ...(pane && { pane }) });
const campaign: View = { kind: "campaign", id: "abc" };

describe("addresses", () => {
  const views: View[] = [
    { kind: "home" },
    { kind: "campaigns" },
    { kind: "campaigns", creating: true },
    campaign,
    { kind: "campaign", id: "abc", pane: "settings" },
    session("s14"),
    session("s14", "story"),
    { kind: "oneshot" },
    { kind: "oneshot", plans: true },
    { kind: "oneshot", plan: "x1" },
    { kind: "sources" },
    { kind: "model" },
    { kind: "data" },
  ];

  test("every view has its own, and comes back from it", () => {
    expect(views.map((view) => viewAt(addressOf(view)))).toEqual(views);
    expect(new Set(views.map(addressOf)).size).toBe(views.length);
  });

  test("one that names nothing goes to the nearest page there is", () => {
    for (const address of ["", "#", "#/", "#/nowhere", "#state=x&code=y"]) expect(viewAt(address)).toEqual({ kind: "home" });
    expect(viewAt("#/campaigns/abc/sessions")).toEqual(campaign);
    expect(viewAt("#/campaigns/abc/sessions/")).toEqual(campaign);
    expect(viewAt("#/campaigns/abc/sessions/s2/settings")).toEqual(session("s2"));
    expect(viewAt("#/drafting-table/nothing")).toEqual({ kind: "oneshot" });
  });

  test("a campaign's says nothing about its name, and is the same every time", () => {
    const id = addressId("Curse of Strahd");
    expect(id).toMatch(/^[0-9a-z]{1,7}$/);
    expect(addressId("Curse of Strahd")).toBe(id);
    expect(addressId("Curse of Strahd 2")).not.toBe(id);
  });

  test("a campaign's views share its page, and another campaign doesn't", () => {
    expect(samePage(session("s1"), { kind: "campaign", id: "abc", pane: "story" })).toBe(true);
    expect(samePage(campaign, { kind: "campaign", id: "xyz" })).toBe(false);
    expect(samePage({ kind: "oneshot" }, { kind: "oneshot", plans: true })).toBe(true);
    expect(samePage({ kind: "sources" }, { kind: "model" })).toBe(false);
  });
});

/** A history that is listened to: what it asked about, what it showed, and what it is told to answer. */
function listening(start?: string) {
  const tab = fakeWindow(start);
  const history = new AppHistory(tab.window);
  const asked: View[] = [];
  const shown: View[] = [];
  const answer = { yes: true };
  const stop = history.listen(
    (view) => (asked.push(view), answer.yes),
    (view) => void shown.push(view),
  );
  return { tab, history, asked, shown, answer, stop };
}

describe("the browser's history", () => {
  test("Back and Forward show what was there, asking once", async () => {
    const { tab, history, asked, shown } = listening();
    history.move(campaign, "push");
    history.move(session("s14"), "push");
    await tab.press(-1);
    await tab.press(-1);
    await tab.press(1);
    expect(shown).toEqual([campaign, { kind: "home" }, campaign]);
    expect(asked).toEqual(shown);
  });

  test("a Back the user thinks better of puts the address back, and nothing else hears of it", async () => {
    const { tab, history, asked, shown, answer } = listening();
    history.move(campaign, "push");
    history.move(session("s14"), "push");
    answer.yes = false;
    await tab.press(-2);
    expect(tab.here()).toBe("/#/campaigns/abc/sessions/s14");
    expect([asked.length, shown.length]).toEqual([1, 0]);
    // And the next one works as if it hadn't happened.
    answer.yes = true;
    await tab.press(-1);
    expect([tab.here(), shown]).toEqual(["/#/campaigns/abc", [campaign]]);
  });

  test("refusing holds for Forward and for a typed address, too", async () => {
    const { tab, history, answer } = listening();
    history.move(campaign, "push");
    await tab.press(-1);
    answer.yes = false;
    await tab.press(1);
    expect(tab.here()).toBe("/");
    await tab.type("/#/model");
    expect(tab.here()).toBe("/");
  });

  test("it survives the sign-in library replacing the first entry's state, and a reload", async () => {
    const { tab, history, stop } = listening();
    tab.forgetState();
    history.move(campaign, "push");
    stop();
    const reloaded = new AppHistory(tab.window);
    expect(reloaded.view()).toEqual(campaign);
    const asked: View[] = [];
    reloaded.listen((view) => (asked.push(view), false), () => {});
    reloaded.move(session("s3"), "push");
    await tab.press(-2);
    expect(asked).toEqual([{ kind: "home" }]);
    expect(tab.here()).toBe("/#/campaigns/abc/sessions/s3");
  });

  test("a Back to the entry the app was loaded at is undone the right way, after an address was typed over it", async () => {
    for (const wiped of [false, true]) {
      const { tab, history, shown, answer } = listening();
      // Back from the sign-in page, whose library puts a state of its own there.
      if (wiped) {
        tab.forgetState();
        history.mark();
      }
      await tab.type("/#/campaigns/abc/characters");
      answer.yes = false;
      await tab.press(-1);
      expect(tab.here()).toBe("/#/campaigns/abc/characters");
      // And the next one is heard.
      answer.yes = true;
      await tab.press(-1);
      expect([tab.here(), shown.at(-1)]).toEqual(["/", { kind: "home" }]);
    }
  });

  test("replacing leaves nothing to go back to", async () => {
    const { tab, history } = listening();
    history.move(session("s14"), "push");
    history.move(campaign, "replace");
    expect(tab.urls()).toEqual(["/", "/#/campaigns/abc"]);
  });

  test("closing what is open over a page is a step back to it, also after swapping it", async () => {
    const { tab, history, shown } = listening();
    history.move(session("s14"), "push");
    history.move(session("s14", "characters"), "over");
    history.move(session("s14", "story"), "swap");
    expect(history.closes()).toBe(true);
    expect(history.move(session("s14"), "close")).toBe(false);
    await Bun.sleep(1);
    expect([tab.here(), shown]).toEqual(["/#/campaigns/abc/sessions/s14", [session("s14")]]);
  });

  test("closing something come to directly puts the page in its place", () => {
    const { tab, history } = listening("/#/campaigns/abc/sessions/s14/story");
    expect(history.closes()).toBe(false);
    expect(history.move(session("s14"), "close")).toBe(true);
    expect(tab.urls()).toEqual(["/#/campaigns/abc/sessions/s14"]);
  });
});
