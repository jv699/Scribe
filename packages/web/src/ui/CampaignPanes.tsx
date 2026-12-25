/**
 * The campaign workspace's right-pane views: Characters, Story So Far, and
 * campaign settings. A port of the terminal app's `screens/campaign-views.ts`:
 * explicit saves, a save refused because the file changed elsewhere says so
 * and offers to reload (never saves over it), and unsaved edits are reported
 * through `dirtyRef` so `CampaignView` can ask before anything leaves them.
 * A field takes no text while its form saves: the save has already read it, and
 * a form that closes or fills in again afterward would drop what was typed.
 * (`readOnly` rather than `disabled`, which would take the focus away.)
 * What counts as an edit is core's `campaign-edits.ts`; the wording of refused
 * saves and questions is in `campaign/panes.ts`.
 */
import { useEffect, useLayoutEffect, useState, type ChangeEvent, type FormEvent, type ReactNode } from "react";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import {
  campaignDetails,
  characterDirty,
  characterDraft,
  characterProblem,
  cleanCharacter,
  cleanDetails,
  detailsDirty,
  detailsProblem,
  storyDirty,
} from "@scribe/core/campaign-edits.ts";
import { errorMessage, plural } from "@scribe/core/format.ts";
import { replaceStorySoFar, rereadCampaign, updateCampaignDetails, type Campaign, type CampaignDetails } from "@scribe/core/store/campaigns.ts";
import {
  createCharacter,
  listCharacters,
  trashCharacter,
  updateCharacter,
  type Character,
  type CharacterInput,
} from "@scribe/core/store/characters.ts";
import {
  CAMPAIGN_GONE,
  PANE_LABELS,
  discardQuestion,
  reloadCampaign,
  saveFailure,
  type SaveFailure,
} from "../campaign/panes.ts";
import { campaignCover, coverText, PLACES, SKY_NAMES } from "../scene.ts";
import type { OpenedSpace } from "../storage.ts";
import { MARKDOWN_COMPONENTS } from "./Chat.tsx";
import { CoverView } from "./SceneView.tsx";

export interface CampaignPaneProps {
  space: OpenedSpace;
  /** Shared with the rest of the page; the store and a reload update it in place. */
  campaign: Campaign;
  /** True while the view holds unsaved edits; `CampaignView` reads it before any move. */
  dirtyRef: { current: boolean };
  /** The campaign object changed (renamed, reloaded): re-render what shows it. */
  onCampaignChange: () => void;
}

/** Keep `dirtyRef` in step with the view, and clear it when the view goes. */
function useReportDirty(dirtyRef: { current: boolean }, dirty: boolean): void {
  useLayoutEffect(() => {
    dirtyRef.current = dirty;
  }, [dirtyRef, dirty]);
  useLayoutEffect(
    () => () => {
      dirtyRef.current = false;
    },
    [dirtyRef],
  );
}

/** A refused save: what happened, and Reload when the file changed elsewhere. */
function FailureNote({ failure, onReload, busy }: { failure: SaveFailure; onReload: () => void; busy: boolean }) {
  return (
    <div className="pane-failure" role="alert">
      <p className="error">{failure.message}</p>
      {failure.conflict && (
        <div className="buttons">
          <button type="button" disabled={busy} onClick={onReload}>
            Reload
          </button>
        </div>
      )}
    </div>
  );
}

/**
 * Re-read the campaign before showing it, so a story the agent appended to
 * (or a rename from another tab after a refresh) since the campaign list
 * loaded isn't edited from a stale copy. From the index: no network.
 */
function FreshCampaign({ space, campaign, onCampaignChange, children }: Omit<CampaignPaneProps, "dirtyRef"> & { children: () => ReactNode }) {
  const [state, setState] = useState<"loading" | "ready" | string>("loading");
  useEffect(() => {
    let live = true;
    rereadCampaign(space.workspace.campaigns, campaign).then(
      (found) => {
        if (!live) return;
        if (found) onCampaignChange();
        setState(found ? "ready" : CAMPAIGN_GONE);
      },
      (e) => live && setState(`Couldn't read the campaign: ${errorMessage(e)}`),
    );
    return () => {
      live = false;
    };
  }, [space, campaign, onCampaignChange]);
  if (state === "loading") return <p className="muted">Loading…</p>;
  if (state !== "ready") return <p className="error">{state}</p>;
  return <>{children()}</>;
}

// Characters

interface CharacterEdit {
  /** null for a new character. */
  character: Character | null;
  baseline: CharacterInput;
  draft: CharacterInput;
}

export function CharactersPane({ space, campaign, dirtyRef }: CampaignPaneProps) {
  const fs = space.workspace.campaigns;
  const [characters, setCharacters] = useState<Character[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [editing, setEditing] = useState<CharacterEdit | null>(null);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<SaveFailure | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const dirty = editing !== null && characterDirty(editing.draft, editing.baseline);
  useReportDirty(dirtyRef, dirty);

  useEffect(() => {
    let live = true;
    listCharacters(fs, campaign).then(
      (found) => live && setCharacters(found),
      (e) => live && setLoadError(`Couldn't list the characters: ${errorMessage(e)}`),
    );
    return () => {
      live = false;
    };
  }, [fs, campaign]);

  const startEdit = (character: Character | null) => {
    const draft = characterDraft(character);
    setEditing({ character, baseline: draft, draft });
    setFailure(null);
    setNotice(null);
  };

  const setField = (key: keyof CharacterInput) => (event: ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => {
    const value = event.target.value;
    setEditing((current) => current && { ...current, draft: { ...current.draft, [key]: value } });
  };

  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (!editing || busy) return;
    const value = cleanCharacter(editing.draft);
    const problem = characterProblem(value);
    if (problem) {
      setFailure({ conflict: false, message: problem });
      return;
    }
    setBusy(true);
    setFailure(null);
    try {
      const saved = editing.character
        ? await updateCharacter(fs, campaign, editing.character, value)
        : await createCharacter(fs, campaign, value);
      setCharacters(await listCharacters(fs, campaign));
      setEditing(null);
      setNotice(`Saved ${saved.name}.`);
    } catch (e) {
      // A new character keeps its draft through a reload: there is nothing of its own to replace it with.
      setFailure(
        editing.character
          ? saveFailure(e, "This character")
          : saveFailure(e, "The party's characters", { replacesEdits: false }),
      );
    } finally {
      setBusy(false);
    }
  };

  const cancel = () => {
    if (dirty && !window.confirm(discardQuestion(PANE_LABELS.characters))) return;
    setEditing(null);
    setFailure(null);
  };

  const remove = async (character: Character) => {
    if (busy) return;
    if (!window.confirm(`Remove ${character.name}? The character's file moves to the campaign's trash.`)) return;
    setBusy(true);
    setFailure(null);
    setNotice(null);
    try {
      await trashCharacter(fs, campaign, character);
      setCharacters(await listCharacters(fs, campaign));
      setNotice(`Moved ${character.name} to the campaign's trash.`);
    } catch (e) {
      setFailure(saveFailure(e, "This character", { action: "removed", replacesEdits: false }));
    } finally {
      setBusy(false);
    }
  };

  const reload = async () => {
    setBusy(true);
    try {
      await space.refresh();
      const found = await listCharacters(fs, campaign);
      setCharacters(found);
      setFailure(null);
      const open = editing?.character;
      if (open) {
        const fresh = found.find((character) => character.path === open.path);
        if (fresh) {
          const draft = characterDraft(fresh);
          setEditing({ character: fresh, baseline: draft, draft });
          setNotice("Reloaded: this is the character as it is now.");
        } else {
          setEditing(null);
          setNotice("That character was removed somewhere else.");
        }
      } else {
        setNotice(editing ? "Reloaded. Save again to add the character." : "Reloaded.");
      }
    } catch (e) {
      setFailure({ conflict: true, message: `Couldn't reload: ${errorMessage(e)}` });
    } finally {
      setBusy(false);
    }
  };

  if (editing) {
    const title = editing.character ? `Edit ${editing.character.name}` : "Add character";
    return (
      <section className="campaign-pane">
        <h2>{title}</h2>
        {notice && <p className="ok">{notice}</p>}
        <form onSubmit={(e) => void save(e)}>
          <div className="field">
            <label htmlFor="character-name">Name</label>
            <input id="character-name" autoFocus readOnly={busy} value={editing.draft.name} onChange={setField("name")} placeholder="Character name" />
          </div>
          <div className="field">
            <label htmlFor="character-class">Class</label>
            <input
              id="character-class"
              readOnly={busy}
              value={editing.draft.className}
              onChange={setField("className")}
              placeholder="Class, playbook, or role (optional)"
            />
          </div>
          <div className="field">
            <label htmlFor="character-description">Description</label>
            <textarea
              id="character-description"
              rows={8}
              readOnly={busy}
              value={editing.draft.description}
              onChange={setField("description")}
              placeholder="Personality, history, relationships, and useful planning hooks"
            />
          </div>
          {failure && <FailureNote failure={failure} busy={busy} onReload={() => void reload()} />}
          <div className="buttons">
            <button type="submit" disabled={busy}>
              {busy ? "Saving…" : "Save"}
            </button>
            <button type="button" className="ghost" disabled={busy} onClick={cancel}>
              Cancel
            </button>
          </div>
        </form>
      </section>
    );
  }

  return (
    <section className="campaign-pane">
      <h2>Characters</h2>
      {loadError && <p className="error">{loadError}</p>}
      {notice && <p className="ok">{notice}</p>}
      {failure && <FailureNote failure={failure} busy={busy} onReload={() => void reload()} />}
      {characters === null && !loadError && <p className="muted">Loading…</p>}
      {characters?.length === 0 && <p className="muted">No party characters yet. Add them so Scribe can plan around the party.</p>}
      {characters && characters.length > 0 && (
        <>
          <p className="muted">{plural(characters.length, "party character")}</p>
          <ul className="characters">
            {characters.map((character) => (
              <li key={character.path} className="panel">
                <div className="character-name">
                  {character.name}
                  {character.className && <span className="muted"> — {character.className}</span>}
                </div>
                {character.description && <p className="character-description">{character.description}</p>}
                <div className="buttons">
                  <button type="button" className="ghost" disabled={busy} aria-label={`Edit ${character.name}`} onClick={() => startEdit(character)}>
                    Edit
                  </button>
                  <button
                    type="button"
                    className="ghost"
                    disabled={busy}
                    aria-label={`Remove ${character.name}`}
                    onClick={() => void remove(character)}
                  >
                    Remove
                  </button>
                </div>
              </li>
            ))}
          </ul>
        </>
      )}
      {characters && (
        <div className="buttons">
          <button type="button" disabled={busy} onClick={() => startEdit(null)}>
            Add character
          </button>
        </div>
      )}
    </section>
  );
}

// Story So Far

export function StoryPane(props: CampaignPaneProps) {
  return <FreshCampaign {...props}>{() => <StoryView {...props} />}</FreshCampaign>;
}

function StoryView({ space, campaign, dirtyRef, onCampaignChange }: CampaignPaneProps) {
  const fs = space.workspace.campaigns;
  /** The story as it was when editing began (what a save expects to replace), and the draft. */
  const [editing, setEditing] = useState<{ baseline: string; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<SaveFailure | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const dirty = editing !== null && storyDirty(editing.text, editing.baseline);
  useReportDirty(dirtyRef, dirty);

  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (!editing || busy) return;
    setBusy(true);
    setFailure(null);
    try {
      await replaceStorySoFar(fs, campaign, editing.text, editing.baseline);
      setEditing(null);
      setNotice("Saved.");
    } catch (e) {
      // The draft stays as typed, so a refused heading can be fixed and saved again.
      setFailure(saveFailure(e, "The story"));
    } finally {
      setBusy(false);
    }
  };

  const cancel = () => {
    if (dirty && !window.confirm(discardQuestion(PANE_LABELS.story))) return;
    setEditing(null);
    setFailure(null);
  };

  const reload = async () => {
    setBusy(true);
    try {
      await reloadCampaign(space, campaign);
      onCampaignChange();
      setEditing(null);
      setFailure(null);
      setNotice("Reloaded: this is the story as it is now.");
    } catch (e) {
      setFailure({ conflict: true, message: `Couldn't reload: ${errorMessage(e)}` });
    } finally {
      setBusy(false);
    }
  };

  if (editing) {
    return (
      <section className="campaign-pane">
        <h2>Edit the Story So Far</h2>
        <form onSubmit={(e) => void save(e)}>
          <div className="field">
            <label htmlFor="story-text">The Story So Far</label>
            <textarea
              id="story-text"
              className="story-editor"
              autoFocus
              rows={16}
              readOnly={busy}
              value={editing.text}
              onChange={(e) => setEditing({ ...editing, text: e.target.value })}
              placeholder="Record the campaign's history in markdown"
            />
            <p className="hint">Markdown. Use ### or smaller for headings: ## separates the sections of the campaign file.</p>
          </div>
          {failure && <FailureNote failure={failure} busy={busy} onReload={() => void reload()} />}
          <div className="buttons">
            <button type="submit" disabled={busy}>
              {busy ? "Saving…" : "Save"}
            </button>
            <button type="button" className="ghost" disabled={busy} onClick={cancel}>
              Cancel
            </button>
          </div>
        </form>
      </section>
    );
  }

  const story = campaign.storySoFar.trim();
  return (
    <section className="campaign-pane">
      <h2>The Story So Far</h2>
      {notice && <p className="ok">{notice}</p>}
      {story ? (
        <div className="story msg assistant">
          <Markdown remarkPlugins={[remarkGfm]} components={MARKDOWN_COMPONENTS}>
            {story}
          </Markdown>
        </div>
      ) : (
        <p className="muted">Nothing has been recorded yet.</p>
      )}
      <div className="buttons">
        <button
          type="button"
          onClick={() => {
            setEditing({ baseline: campaign.storySoFar, text: campaign.storySoFar });
            setNotice(null);
          }}
        >
          {story ? "Edit" : "Add campaign history"}
        </button>
      </div>
    </section>
  );
}

// Campaign settings

export function CampaignSettingsPane(props: CampaignPaneProps) {
  return <FreshCampaign {...props}>{() => <SettingsView {...props} />}</FreshCampaign>;
}

function SettingsView({ space, campaign, dirtyRef, onCampaignChange }: CampaignPaneProps) {
  const fs = space.workspace.campaigns;
  /** The details as last read or saved: what a save expects to find. */
  const [baseline, setBaseline] = useState<Required<CampaignDetails>>(() => campaignDetails(campaign));
  const [draft, setDraft] = useState<Required<CampaignDetails>>(baseline);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<SaveFailure | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const dirty = detailsDirty(draft, baseline);
  useReportDirty(dirtyRef, dirty);

  const setField = (key: keyof CampaignDetails) => (event: ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => {
    const value = event.target.value;
    setDraft((current) => ({ ...current, [key]: value }));
    setNotice(null);
  };

  const showSaved = (message: string) => {
    const next = campaignDetails(campaign);
    setBaseline(next);
    setDraft(next);
    setFailure(null);
    setNotice(message);
    onCampaignChange();
  };

  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    const value = cleanDetails(draft);
    const problem = detailsProblem(value);
    if (problem) {
      setFailure({ conflict: false, message: problem });
      return;
    }
    setBusy(true);
    setFailure(null);
    try {
      await updateCampaignDetails(fs, campaign, value, baseline);
      showSaved("Saved.");
    } catch (e) {
      setFailure(saveFailure(e, "The campaign settings"));
    } finally {
      setBusy(false);
    }
  };

  const revert = () => {
    if (!window.confirm(discardQuestion(PANE_LABELS.settings))) return;
    setDraft(baseline);
    setFailure(null);
  };

  const reload = async () => {
    setBusy(true);
    try {
      await reloadCampaign(space, campaign);
      showSaved("Reloaded: these are the settings as they are now.");
    } catch (e) {
      setFailure({ conflict: true, message: `Couldn't reload: ${errorMessage(e)}` });
    } finally {
      setBusy(false);
    }
  };

  return (
    <section className="campaign-pane">
      <h2>Campaign settings</h2>
      <form onSubmit={(e) => void save(e)}>
        <div className="field">
          <label htmlFor="campaign-name">Name</label>
          <input id="campaign-name" readOnly={busy} value={draft.name} onChange={setField("name")} placeholder="Campaign name" />
        </div>
        <div className="field">
          <label htmlFor="campaign-system">Game system</label>
          <input id="campaign-system" readOnly={busy} value={draft.system} onChange={setField("system")} placeholder="D&D 5e, Shadowdark, Mothership…" />
        </div>
        <div className="field">
          <label htmlFor="campaign-short">Short description</label>
          <input
            id="campaign-short"
            readOnly={busy}
            value={draft.shortDescription}
            onChange={setField("shortDescription")}
            placeholder="A one-line campaign premise"
          />
        </div>
        <div className="field">
          <label htmlFor="campaign-background">Background</label>
          <textarea
            id="campaign-background"
            rows={6}
            readOnly={busy}
            value={draft.description}
            onChange={setField("description")}
            placeholder="Setting, premise, factions, and starting situation"
          />
        </div>
        <div className="field">
          <label htmlFor="campaign-preferences">Planning preferences</label>
          <textarea
            id="campaign-preferences"
            rows={6}
            readOnly={busy}
            value={draft.planningPreferences}
            onChange={setField("planningPreferences")}
            placeholder="Tone, house rules, boundaries, and planning preferences"
          />
          <p className="hint">Markdown. Use ### or smaller for headings: ## separates the sections of the campaign file.</p>
        </div>
        <CoverField
          dir={campaign.dir}
          value={draft.cover}
          disabled={busy}
          onChange={(cover) => {
            setDraft((current) => ({ ...current, cover }));
            setNotice(null);
          }}
        />
        {notice && <p className="ok">{notice}</p>}
        {failure && <FailureNote failure={failure} busy={busy} onReload={() => void reload()} />}
        <div className="buttons">
          <button type="submit" disabled={busy || !dirty}>
            {busy ? "Saving…" : "Save"}
          </button>
          <button type="button" className="ghost" disabled={busy || !dirty} onClick={revert}>
            Discard changes
          </button>
        </div>
      </form>
    </section>
  );
}

/** The campaign's cover: a place and a sky, each shown as the picture picking it would give. */
function CoverField({
  dir,
  value,
  disabled,
  onChange,
}: {
  dir: string;
  value: string;
  disabled: boolean;
  onChange: (cover: string) => void;
}) {
  const cover = campaignCover({ dir, cover: value });
  const choice = (group: string, name: string, next: typeof cover) => (
    <label key={name} className="cover-choice">
      <input
        type="radio"
        name={group}
        checked={coverText(next) === coverText(cover)}
        onChange={() => onChange(coverText(next))}
      />
      <CoverView campaign={{ dir, cover: coverText(next) }} className="cover" />
      <span>{name}</span>
    </label>
  );
  return (
    <div className="field cover-field">
      <fieldset disabled={disabled}>
        <legend>Cover</legend>
        {PLACES.map((place) => choice("cover-place", place, { ...cover, place }))}
      </fieldset>
      <fieldset disabled={disabled}>
        <legend>Cover colors</legend>
        {SKY_NAMES.map((sky) => choice("cover-sky", sky, { ...cover, sky }))}
      </fieldset>
    </div>
  );
}
