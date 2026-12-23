import { useCallback, useEffect, useState, type FormEvent } from "react";
import { errorMessage } from "@scribe/core/format.ts";
import { createCampaign, listCampaigns, type Campaign } from "@scribe/core/store/campaigns.ts";
import { campaignSummaries, type CampaignSummary } from "../campaign/summary.ts";
import { campaignCover, type Scene } from "../scene.ts";
import type { OpenedSpace } from "../storage.ts";
import { SceneView } from "./SceneView.tsx";

/** The landscape over the list: the app's own, the same for everyone. */
const HERO: Scene = { seed: "hearth", place: "camp", sky: "ember" };

export function Campaigns({ space, onOpen }: { space: OpenedSpace; onOpen: (campaign: Campaign) => void }) {
  const fs = space.workspace.campaigns;
  const [campaigns, setCampaigns] = useState<CampaignSummary[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);

  const load = useCallback(async () => {
    try {
      setCampaigns(await campaignSummaries(fs, await listCampaigns(fs)));
      setLoadError(null);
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

  if (creating) {
    return (
      <NewCampaignForm
        space={space}
        onDone={async (created) => {
          setCreating(false);
          if (created) await load();
        }}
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
      {campaigns === null && !loadError && <p className="muted">Loading…</p>}
      {campaigns?.length === 0 && <p className="muted">No campaigns yet.</p>}
      {campaigns && campaigns.length > 0 && (
        <ul className="campaigns">
          {campaigns.map(({ campaign, blurb, latest }) => (
            <li key={campaign.dir}>
              <button type="button" className="campaign-open" onClick={() => onOpen(campaign)}>
                <SceneView scene={campaignCover(campaign)} width={128} height={48} className="cover" />
                <span className="name">{campaign.name}</span>
                {campaign.system && <span className="system">{campaign.system}</span>}
                {blurb && <span className="blurb">{blurb}</span>}
                <span className="latest">{latest}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
      <div className="buttons">
        <button type="button" onClick={() => setCreating(true)}>
          New campaign
        </button>
        <button type="button" className="ghost" onClick={() => void refresh()}>
          Refresh
        </button>
      </div>
    </section>
  );
}

function NewCampaignForm({ space, onDone }: { space: OpenedSpace; onDone: (created: boolean) => void | Promise<void> }) {
  const [name, setName] = useState("");
  const [system, setSystem] = useState("");
  const [description, setDescription] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!name.trim()) {
      setError("Give the campaign a name.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await createCampaign(space.workspace.campaigns, {
        name: name.trim(),
        system: system.trim(),
        description: description.trim(),
      });
      await onDone(true);
    } catch (e) {
      setError(`Couldn't create the campaign: ${errorMessage(e)}`);
      setBusy(false);
    }
  };

  return (
    <form onSubmit={(e) => void submit(e)}>
      <h1>New campaign</h1>
      <div className="field">
        <label htmlFor="campaign-name">Name</label>
        <input id="campaign-name" value={name} onChange={(e) => setName(e.target.value)} placeholder="Curse of Strahd" />
      </div>
      <div className="field">
        <label htmlFor="campaign-system">System</label>
        <input id="campaign-system" value={system} onChange={(e) => setSystem(e.target.value)} placeholder="D&D 5e" />
      </div>
      <div className="field">
        <label htmlFor="campaign-background">Background</label>
        <textarea
          id="campaign-background"
          value={description}
          onChange={(e) => setDescription(e.target.value)}
          placeholder="Where the story starts, what the players should know, the tone you want."
        />
        <p className="hint">Use ### or smaller headings inside it; ## headings separate the campaign's sections.</p>
      </div>
      {error && <p className="error">{error}</p>}
      <div className="buttons">
        <button type="submit" disabled={busy}>
          {busy ? "Creating…" : "Create"}
        </button>
        <button type="button" className="ghost" disabled={busy} onClick={() => void onDone(false)}>
          Cancel
        </button>
      </div>
    </form>
  );
}
