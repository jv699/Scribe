/**
 * The campaign's views: Characters, Story So Far, and campaign settings, on
 * the campaign's page or (the first two) beside a session's chat. A port of the terminal app's `screens/campaign-views.ts`:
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
  PANE_IDLE,
  PANE_LABELS,
  deleteCampaignQuestion,
  discardQuestion,
  reloadCampaign,
  reloadFailure,
  runEdit,
  saveFailure,
  type PaneStatus,
  type SaveFailure,
} from "../campaign/panes.ts";
import type { OpenPage } from "../chat/leave.ts";
import type { PaneName } from "../navigation.ts";
import { campaignCover, coverText, PLACES, SKY_NAMES } from "../scene.ts";
import type { OpenedSpace } from "../storage.ts";
import { Prose } from "./Prose.tsx";
import { CoverView } from "./SceneView.tsx";

export interface CampaignPaneProps {
  space: OpenedSpace;
  /** Shared with the rest of the page; the store and a reload update it in place. */
  campaign: Campaign;
  /** True while the view holds unsaved edits; `CampaignView` reads it before any move. */
  dirtyRef: { current: boolean };
  /** Told of every save, so signing out waits for it. */
  page: OpenPage;
  /** The campaign object changed (renamed, reloaded): re-render what shows it. */
  onCampaignChange: () => void;
}

export interface CampaignSettingsProps extends CampaignPaneProps {
  /** Delete the campaign and leave it. Throws, still in the campaign, when that failed. */
  onDelete: () => Promise<void>;
  /** Nothing can be deleted any more: the sign-in has ended. */
  ended: boolean;
}

/**
 * What the three views share: how the last save, removal or reload went, one
 * at a time, and whether there are unsaved edits. Each view keeps its own
 * fields, and says what to do and how a refusal reads.
 */
function useEditor(name: PaneName, { dirtyRef, page }: Pick<CampaignPaneProps, "dirtyRef" | "page">, dirty: boolean) {
  const [status, setStatus] = useState<PaneStatus>(PANE_IDLE);
  // Kept in step with the view, and cleared when the view goes.
  useLayoutEffect(() => {
    dirtyRef.current = dirty;
  }, [dirtyRef, dirty]);
  useLayoutEffect(
    () => () => {
      dirtyRef.current = false;
    },
    [dirtyRef],
  );
  return {
    ...status,
    clear: () => setStatus(PANE_IDLE),
    clearNotice: () => setStatus((now) => ({ ...now, notice: null })),
    /** Something to put right before it can be saved. */
    refuse: (message: string) => setStatus({ ...PANE_IDLE, failure: { conflict: false, message } }),
    /** Save or remove; `work` returns what to say once it is done. */
    save: (work: () => Promise<string>, refused: (error: unknown) => SaveFailure) => page.land(runEdit(setStatus, work, refused)),
    reload: (work: () => Promise<string>) => runEdit(setStatus, work, reloadFailure, status),
    /** Whether the edits may go: true when there are none, or the user agrees. */
    mayDiscard: () => !dirty || window.confirm(discardQuestion(PANE_LABELS[name])),
  };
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
function FreshCampaign({ space, campaign, onCampaignChange, children }: Pick<CampaignPaneProps, "space" | "campaign" | "onCampaignChange"> & { children: () => ReactNode }) {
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

export function CharactersPane(props: CampaignPaneProps) {
  const { space, campaign } = props;
  const fs = space.workspace.campaigns;
  const [characters, setCharacters] = useState<Character[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [editing, setEditing] = useState<CharacterEdit | null>(null);

  const editor = useEditor("characters", props, editing !== null && characterDirty(editing.draft, editing.baseline));
  const { busy, failure, notice } = editor;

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
    editor.clear();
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
      editor.refuse(problem);
      return;
    }
    await editor.save(
      async () => {
        const saved = editing.character
          ? await updateCharacter(fs, campaign, editing.character, value)
          : await createCharacter(fs, campaign, value);
        setCharacters(await listCharacters(fs, campaign));
        setEditing(null);
        return `Saved ${saved.name}.`;
      },
      // A new character keeps its draft through a reload: there is nothing of its own to replace it with.
      (e) =>
        editing.character
          ? saveFailure(e, "This character")
          : saveFailure(e, "The party's characters", { replacesEdits: false }),
    );
  };

  const cancel = () => {
    if (!editor.mayDiscard()) return;
    setEditing(null);
    editor.clear();
  };

  const remove = async (character: Character) => {
    if (busy) return;
    if (!window.confirm(`Remove ${character.name}? The character's file moves to the campaign's trash.`)) return;
    await editor.save(
      async () => {
        await trashCharacter(fs, campaign, character);
        setCharacters(await listCharacters(fs, campaign));
        return `Moved ${character.name} to the campaign's trash.`;
      },
      (e) => saveFailure(e, "This character", { action: "removed", replacesEdits: false }),
    );
  };

  const reload = () =>
    editor.reload(async () => {
      await space.refresh();
      const found = await listCharacters(fs, campaign);
      setCharacters(found);
      const open = editing?.character;
      if (!open) return editing ? "Reloaded. Save again to add the character." : "Reloaded.";
      const fresh = found.find((character) => character.path === open.path);
      if (!fresh) {
        setEditing(null);
        return "That character was removed somewhere else.";
      }
      const draft = characterDraft(fresh);
      setEditing({ character: fresh, baseline: draft, draft });
      return "Reloaded: this is the character as it is now.";
    });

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
      <h2 className="view-title">Characters</h2>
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

function StoryView(props: CampaignPaneProps) {
  const { space, campaign, onCampaignChange } = props;
  const fs = space.workspace.campaigns;
  /** The story as it was when editing began (what a save expects to replace), and the draft. */
  const [editing, setEditing] = useState<{ baseline: string; text: string } | null>(null);

  const editor = useEditor("story", props, editing !== null && storyDirty(editing.text, editing.baseline));
  const { busy, failure, notice } = editor;

  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (!editing || busy) return;
    await editor.save(
      async () => {
        await replaceStorySoFar(fs, campaign, editing.text, editing.baseline);
        setEditing(null);
        return "Saved.";
      },
      // The draft stays as typed, so a refused heading can be fixed and saved again.
      (e) => saveFailure(e, "The story"),
    );
  };

  const cancel = () => {
    if (!editor.mayDiscard()) return;
    setEditing(null);
    editor.clear();
  };

  const reload = () =>
    editor.reload(async () => {
      await reloadCampaign(space, campaign);
      onCampaignChange();
      setEditing(null);
      return "Reloaded: this is the story as it is now.";
    });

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
      <h2 className="view-title">The Story So Far</h2>
      {notice && <p className="ok">{notice}</p>}
      {story ? (
        <div className="story msg assistant">
          <Prose>{story}</Prose>
        </div>
      ) : (
        <p className="muted">Nothing has been recorded yet.</p>
      )}
      <div className="buttons">
        <button
          type="button"
          onClick={() => {
            setEditing({ baseline: campaign.storySoFar, text: campaign.storySoFar });
            editor.clear();
          }}
        >
          {story ? "Edit" : "Add campaign history"}
        </button>
      </div>
    </section>
  );
}

// Campaign settings

export function CampaignSettingsPane(props: CampaignSettingsProps) {
  return <FreshCampaign {...props}>{() => <SettingsView {...props} />}</FreshCampaign>;
}

function SettingsView(props: CampaignSettingsProps) {
  const { space, campaign, page, onCampaignChange, onDelete, ended } = props;
  const fs = space.workspace.campaigns;
  /** The details as last read or saved: what a save expects to find. */
  const [baseline, setBaseline] = useState<Required<CampaignDetails>>(() => campaignDetails(campaign));
  const [draft, setDraft] = useState<Required<CampaignDetails>>(baseline);

  const dirty = detailsDirty(draft, baseline);
  const editor = useEditor("settings", props, dirty);
  const { failure, notice } = editor;
  /** How deleting the campaign stands: said beside its own button, below the form. */
  const [deletion, setDeletion] = useState<PaneStatus>(PANE_IDLE);
  const busy = editor.busy || deletion.busy;

  const setField = (key: keyof CampaignDetails) => (event: ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => {
    const value = event.target.value;
    setDraft((current) => ({ ...current, [key]: value }));
    editor.clearNotice();
  };

  /** The form stays open: it takes the campaign as it now is. */
  const showCampaign = () => {
    const next = campaignDetails(campaign);
    setBaseline(next);
    setDraft(next);
    onCampaignChange();
  };

  const save = async (event: FormEvent) => {
    event.preventDefault();
    if (busy) return;
    const value = cleanDetails(draft);
    const problem = detailsProblem(value);
    if (problem) {
      editor.refuse(problem);
      return;
    }
    await editor.save(
      async () => {
        await updateCampaignDetails(fs, campaign, value, baseline);
        showCampaign();
        return "Saved.";
      },
      (e) => saveFailure(e, "The campaign settings"),
    );
  };

  const revert = () => {
    if (!editor.mayDiscard()) return;
    setDraft(baseline);
    editor.clear();
  };

  const reload = () =>
    editor.reload(async () => {
      await reloadCampaign(space, campaign);
      showCampaign();
      return "Reloaded: these are the settings as they are now.";
    });

  const remove = () => {
    if (busy || !window.confirm(deleteCampaignQuestion(campaign, page.chat?.isBusy ?? false))) return;
    // Not through `editor.save`: deleting waits for every save on its way, and would wait for itself.
    void runEdit(
      setDeletion,
      async () => {
        await onDelete();
        return "Deleted.";
      },
      (e) => ({ conflict: false, message: `Couldn't delete the campaign: ${errorMessage(e)}` }),
    );
  };

  return (
    <section className="campaign-pane">
      <h2 className="view-title">Campaign settings</h2>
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
            editor.clearNotice();
          }}
        />
        {notice && <p className="ok">{notice}</p>}
        {failure && <FailureNote failure={failure} busy={busy} onReload={() => void reload()} />}
        <div className="buttons">
          <button type="submit" disabled={busy || !dirty}>
            {editor.busy ? "Saving…" : "Save"}
          </button>
          <button type="button" className="ghost" disabled={busy || !dirty} onClick={revert}>
            Discard changes
          </button>
        </div>
      </form>
      <div className="delete-campaign">
        <h3>Delete campaign</h3>
        <p className="hint">Takes the campaign off your list, with its sessions, conversations and characters.</p>
        {deletion.failure && (
          <p className="error" role="alert">
            {deletion.failure.message}
          </p>
        )}
        <div className="buttons">
          <button type="button" className="ghost danger" disabled={busy || ended} onClick={remove}>
            {deletion.busy ? "Deleting…" : "Delete campaign…"}
          </button>
        </div>
      </div>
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
