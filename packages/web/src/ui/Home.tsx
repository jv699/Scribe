/**
 * Home, behind the Scribe logo: a campfire, and the campaign opened last to go
 * on with. Campaigns is the list of everything; this is where you were.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { errorMessage } from "@scribe/core/format.ts";
import { listCampaigns, type Campaign } from "@scribe/core/store/campaigns.ts";
import { byRecency } from "../campaign/recent.ts";
import { campaignBlurb, lastChapter, latestLine } from "../campaign/summary.ts";
import type { OpenedSpace } from "../storage.ts";
import { within } from "../within.ts";
import { CampfireScene } from "./Campfire.tsx";
import { Prose } from "./Prose.tsx";

/** The longest the page waits for the newest session's title, when long notes have to be downloaded for it. */
const LATEST_WAIT_MS = 1000;

/** The heading over the campaign to go on with. True at any hour and in any system, and no longer than these: the longest just fits on one line on a phone (`.home > h1`). */
const WELCOMES = [
  "The fire's still lit",
  "Your seat's still warm",
  "The embers held",
  "Now, where were we?",
  "The tale's not done",
  "The ink's still wet",
  "The road's still open",
  "The dice are restless",
  "The party's waiting",
  "They suspect nothing",
];
/** Picked once per page load, so it stays the same when the page renders again or is come back to. */
const welcome = WELCOMES[Math.floor(Math.random() * WELCOMES.length)]!;

export function Home({
  space,
  arriving,
  onOpen,
  onCreate,
}: {
  space: OpenedSpace;
  /** The app has just loaded, rather than come back here (`Shell.tsx`). */
  arriving: boolean;
  onOpen: (campaign: Campaign) => void;
  onCreate: () => void;
}) {
  const { workspace } = space;
  /** The one to go on with first; null until they are listed. */
  const [campaigns, setCampaigns] = useState<Campaign[] | null>(null);
  /** The first one's newest session. Null while long notes are still being downloaded, "" when they couldn't be. */
  const [latest, setLatest] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    setError(null);
    try {
      const listed = await byRecency(workspace, await listCampaigns(workspace.campaigns));
      // Before anything is shown: the fire is laid where the words leave room, and words that come later move it.
      if (listed[0]) {
        const reading = latestLine(workspace.campaigns, listed[0]).then(setLatest);
        await within(LATEST_WAIT_MS, reading);
      }
      setCampaigns(listed);
    } catch (e) {
      setError(`Couldn't list your campaigns: ${errorMessage(e)}`);
    }
  }, [workspace]);
  useEffect(() => {
    void load();
  }, [load]);

  const current = campaigns?.[0];
  if (!campaigns && !error) {
    return (
      <p className="muted late" role="status">
        Loading…
      </p>
    );
  }
  return (
    <section className="home" aria-label="Home">
      {campaigns && <h1>{current ? welcome : "Pull up a log"}</h1>}
      {error && (
        <div className="panel">
          <p className="error">{error}</p>
          <div className="buttons">
            <button type="button" onClick={() => void load()}>
              Try again
            </button>
          </div>
        </div>
      )}
      {current && <Continue key={current.dir} campaign={current} latest={latest} onOpen={() => onOpen(current)} />}
      {campaigns?.length === 0 && (
        <div className="panel">
          <h2>Every campaign starts here</h2>
          <p>Name a world and pick a system. Scribe helps you plan the rest, one session at a time.</p>
          <div className="buttons">
            <button type="button" onClick={onCreate}>
              Start your first campaign
            </button>
          </div>
        </div>
      )}
      {/* Behind the words, and after them for the keyboard: Continue comes first. */}
      <CampfireScene campaigns={campaigns ?? []} lighting={arriving} onOpen={onOpen} />
    </section>
  );
}

function Continue({ campaign, latest, onOpen }: { campaign: Campaign; latest: string | null; onOpen: () => void }) {
  const [reading, setReading] = useState(false);
  const blurb = campaignBlurb(campaign);
  const chapter = lastChapter(campaign.storySoFar);
  return (
    <>
      <div className="panel">
        <p className="campaign">{[campaign.name, campaign.system].filter(Boolean).join(", ")}</p>
        {latest !== "" && <h2>{latest ?? "\u00a0"}</h2>}
        {blurb && <p className="blurb">{blurb}</p>}
        <div className="buttons">
          <button type="button" onClick={onOpen}>
            Continue
          </button>
          {chapter && (
            <button type="button" className="ghost" onClick={() => setReading(true)}>
              Previously on…
            </button>
          )}
        </div>
      </div>
      {reading && <Previously name={campaign.name} chapter={chapter} onClose={() => setReading(false)} />}
    </>
  );
}

/** Where the story left off, on parchment over the fire: to read out at the table. */
function Previously({ name, chapter, onClose }: { name: string; chapter: string; onClose: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const title = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    // Not again when the effect runs twice in development.
    if (!dialog.current?.open) dialog.current?.showModal();
    // It would be the button under the text, and a long chapter would open scrolled down to it.
    title.current?.focus();
  }, []);
  return (
    <dialog ref={dialog} className="previously" aria-labelledby="previously-title" onClose={onClose}>
      <div className="msg story">
        <h2 ref={title} id="previously-title" tabIndex={-1}>Previously on {name}</h2>
        <Prose>{chapter}</Prose>
        <div className="buttons">
          {/* Closing it, rather than only taking it off the page, puts the focus back where it was. */}
          <button type="button" onClick={() => dialog.current?.close()}>
            Back to the fire
          </button>
        </div>
      </div>
    </dialog>
  );
}
