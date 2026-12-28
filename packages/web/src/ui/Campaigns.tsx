import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { errorMessage } from "@scribe/core/format.ts";
import { createCampaign, listCampaigns, type Campaign, type NewCampaign } from "@scribe/core/store/campaigns.ts";
import { campaignBlurb, latestLine } from "../campaign/summary.ts";
import { LEAVE_NEW_CAMPAIGN, type OpenPage } from "../chat/leave.ts";
import type { Scene } from "../scene.ts";
import type { OpenedSpace } from "../storage.ts";
import { useLeaveCheck, useMounted } from "./chat-shell.tsx";
import type { Go } from "./App.tsx";
import { CoverView, SceneView } from "./SceneView.tsx";

/** The landscape over the list: the app's own, the same for everyone. */
const HERO: Scene = { seed: "hearth", place: "camp", sky: "ember" };

export function Campaigns({
  space,
  page,
  creating,
  go,
  onOpen,
}: {
  space: OpenedSpace;
  page: OpenPage;
  /** The New campaign form, which has an address of its own. */
  creating: boolean;
  go: Go;
  onOpen: (campaign: Campaign) => void;
}) {
  const fs = space.workspace.campaigns;
  const [campaigns, setCampaigns] = useState<{ campaign: Campaign; blurb: string }[] | null>(null);
  /** Each campaign's newest session, by folder: filled in once the cards are up. */
  const [latest, setLatest] = useState<Record<string, string>>({});
  const loads = useRef(0);
  const [loadError, setLoadError] = useState<string | null>(null);

  const load = useCallback(async () => {
    const load = ++loads.current;
    try {
      const listed = await listCampaigns(fs);
      if (load !== loads.current) return;
      setCampaigns(listed.map((campaign) => ({ campaign, blurb: campaignBlurb(campaign) })));
      setLoadError(null);
      for (const campaign of listed)
        void latestLine(fs, campaign).then((line) => {
          if (load === loads.current) setLatest((lines) => ({ ...lines, [campaign.dir]: line }));
        });
    } catch (error) {
      setLoadError(`Couldn't list your campaigns: ${errorMessage(error)}`);
    }
  }, [fs]);

  useEffect(() => {
    void load();
  }, [load]);

  const refresh = async () => {
    try {
      await space.refresh();
      await load();
    } catch (error) {
      setLoadError(`Couldn't refresh: ${errorMessage(error)}`);
    }
  };

  /** Kept here, not in the form: Back leaves that while the campaign is still being created. */
  const [createError, setCreateError] = useState<string | null>(null);
  const create = async (input: NewCampaign): Promise<boolean> => {
    setCreateError(null);
    try {
      await page.land(createCampaign(fs, input));
    } catch (e) {
      setCreateError(`Couldn't create the campaign: ${errorMessage(e)}`);
      return false;
    }
    await load();
    return true;
  };

  if (creating) {
    return (
      <NewCampaignForm
        page={page}
        error={createError}
        onCreate={create}
        onClose={() => go({ kind: "campaigns" }, "close")}
      />
    );
  }

  return (
    <section className="campaigns-page">
      <div className="cover-head hero">
        <SceneView scene={HERO} width={320} height={84} className="backdrop-scene" />
        <h1>Campaigns</h1>
      </div>
      {loadError && <p className="error">{loadError}</p>}
      {createError && <p className="error">{createError}</p>}
      {campaigns === null && !loadError && <p className="muted">Loading…</p>}
      {campaigns?.length === 0 && <p className="muted">No campaigns yet.</p>}
      {campaigns && campaigns.length > 0 && (
        <ul className="campaigns">
          {campaigns.map(({ campaign, blurb }) => (
            <li key={campaign.dir}>
              <button type="button" className="campaign-open" onClick={() => onOpen(campaign)}>
                <CoverView campaign={campaign} className="cover" />
                <span className="name">{campaign.name}</span>
                {campaign.system && <span className="system">{campaign.system}</span>}
                {blurb && <span className="blurb">{blurb}</span>}
                <span className="latest">{latest[campaign.dir] || "\u00a0"}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
      <div className="buttons">
        <button
          type="button"
          onClick={() => {
            setCreateError(null);
            go({ kind: "campaigns", creating: true }, "over");
          }}
        >
          New campaign
        </button>
        <button type="button" className="ghost" onClick={() => void refresh()}>
          Refresh
        </button>
      </div>
    </section>
  );
}

function NewCampaignForm({
  page,
  error,
  onCreate,
  onClose,
}: {
  page: OpenPage;
  /** Why the last try failed. */
  error: string | null;
  /** Whether it was created. */
  onCreate: (input: NewCampaign) => Promise<boolean>;
  /** Back to the list, asking first about what is typed. */
  onClose: () => void;
}) {
  /** Left while it was being created: the list isn't to be brought back then. */
  const mounted = useMounted();
  const [name, setName] = useState("");
  const [system, setSystem] = useState("");
  const [description, setDescription] = useState("");
  const [busy, setBusy] = useState(false);
  const [unnamed, setUnnamed] = useState(false);

  const unsaved = () => `${name}${system}${description}`.trim() !== "";
  /** While it is being created there is nothing left to lose: leaving doesn't stop it. */
  const questions = () => (unsaved() && !busy ? [LEAVE_NEW_CAMPAIGN] : []);
  useLeaveCheck(page, { questions, unsaved });

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setUnnamed(!name.trim());
    if (!name.trim()) return;
    setBusy(true);
    const created = await onCreate({ name: name.trim(), system: system.trim(), description: description.trim() });
    if (created && mounted.current) onClose();
    setBusy(false);
  };

  return (
    <form onSubmit={(e) => void submit(e)}>
      <h1>New campaign</h1>
      <div className="field">
        <label htmlFor="campaign-name">Name</label>
        <input id="campaign-name" readOnly={busy} value={name} onChange={(e) => setName(e.target.value)} placeholder="Curse of Strahd" />
      </div>
      <div className="field">
        <label htmlFor="campaign-system">System</label>
        <input id="campaign-system" readOnly={busy} value={system} onChange={(e) => setSystem(e.target.value)} placeholder="D&D 5e" />
      </div>
      <div className="field">
        <label htmlFor="campaign-background">Background</label>
        <textarea
          id="campaign-background"
          readOnly={busy}
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          placeholder="Where the story starts, what the players should know, the tone you want."
        />
        <p className="hint">Use ### or smaller headings inside it; ## headings separate the campaign's sections.</p>
      </div>
      {unnamed ? <p className="error">Give the campaign a name.</p> : error && <p className="error">{error}</p>}
      <div className="buttons">
        <button type="submit" disabled={busy}>
          {busy ? "Creating…" : "Create"}
        </button>
        <button type="button" className="ghost" disabled={busy} onClick={onClose}>
          Cancel
        </button>
      </div>
    </form>
  );
}
