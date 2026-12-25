import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { errorMessage, formatDollars } from "@scribe/core/format.ts";
import type { Workspace } from "@scribe/core/platform/fs.ts";
import { baseUrlProblem, checkProvider } from "@scribe/core/provider/check.ts";
import { hostOf, listModelInfos } from "@scribe/core/provider/openai.ts";
import { tokenPrices } from "@scribe/core/provider/pricing.ts";
import type { ModelInfo } from "@scribe/core/provider/types.ts";
import type { Settings } from "@scribe/core/store/settings.ts";
import { forgetKey, hasKey, keyFieldFor, keyFieldUsedAt, OPENROUTER_KEY_REF, PASTED_KEY_REF, setKey, useKeys } from "../model/keys.ts";
import { disconnectOpenRouter, OPENROUTER_BASE_URL, startOpenRouterConnect } from "../model/openrouter.ts";
import { WEB_ADVICE } from "../model/provider.ts";
import { providerProblem, updateWebSettings, usesOpenRouter, type WebSettingsPatch } from "../model/settings.ts";

/** How many matching OpenRouter models the picker lists at once; the filter narrows the rest. */
const SHOWN_MODELS = 40;

export interface ModelSettingsProps {
  workspace: Workspace;
  /** The current web settings (from `loadWebSettings`). */
  settings: Settings;
  /** After a save, with the settings as saved. */
  onSaved(settings: Settings): void;
  /** Shown at the top, e.g. a failed OpenRouter connect from `completeOpenRouterConnect`. */
  notice?: string | undefined;
}

type TestState = { kind: "idle" } | { kind: "testing" } | { kind: "ok" } | { kind: "failed"; message: string };

/** The Model screen: OpenRouter sign-in and model, or another OpenAI-compatible provider. */
export function ModelSettings({ workspace, settings, onSaved, notice }: ModelSettingsProps) {
  useKeys();
  const [saveError, setSaveError] = useState<string | null>(null);
  const [test, setTest] = useState<TestState>({ kind: "idle" });
  const testRun = useRef(0);

  // A test result describes the settings it ran on.
  useEffect(() => {
    testRun.current++;
    setTest({ kind: "idle" });
  }, [settings.baseUrl, settings.model, settings.apiKeyEnv]);

  const save = async (patch: WebSettingsPatch): Promise<boolean> => {
    setSaveError(null);
    try {
      onSaved(await updateWebSettings(workspace, patch));
      return true;
    } catch (error) {
      setSaveError(`Couldn't save: ${errorMessage(error)}`);
      return false;
    }
  };

  const runTest = async () => {
    const run = ++testRun.current;
    const problem = providerProblem(settings);
    if (problem) {
      setTest({ kind: "failed", message: problem });
      return;
    }
    setTest({ kind: "testing" });
    const failure = await checkProvider(
      { baseUrl: settings.baseUrl, model: settings.model, apiKeyEnv: settings.apiKeyEnv },
      { reasoningEffort: settings.reasoningEffort, advice: WEB_ADVICE },
    );
    if (run !== testRun.current) return;
    setTest(failure ? { kind: "failed", message: failure } : { kind: "ok" });
  };

  const problem = providerProblem(settings);
  const onOpenRouter = usesOpenRouter(settings);

  return (
    <section className="model-settings">
      <h1>Model</h1>
      {notice && <p className="error">{notice}</p>}

      <div className="panel">
        {settings.model && settings.baseUrl ? (
          <p>
            Chats use <strong>{settings.model}</strong> on {safeHost(settings.baseUrl)}.
          </p>
        ) : (
          <p>No model chosen yet.</p>
        )}
        {problem && settings.model && <p className="error">{problem}</p>}
        <div className="buttons">
          <button type="button" className="ghost" disabled={test.kind === "testing"} onClick={() => void runTest()}>
            Test connection
          </button>
        </div>
        {test.kind === "testing" && <p className="muted test-result">Checking…</p>}
        {test.kind === "ok" && <p className="ok test-result">✓ Connected</p>}
        {test.kind === "failed" && <p className="error test-result">✗ {test.message}</p>}
      </div>
      {saveError && <p className="error">{saveError}</p>}

      <h2>OpenRouter</h2>
      <OpenRouterSection current={onOpenRouter ? settings.model : undefined} onChoose={(model) => save({ baseUrl: OPENROUTER_BASE_URL, model, apiKeyEnv: OPENROUTER_KEY_REF })} />

      <details className="advanced" open={!onOpenRouter && !!settings.baseUrl}>
        <summary>Advanced: another provider</summary>
        <OtherProviderForm settings={settings} onSave={save} />
      </details>
    </section>
  );
}

function safeHost(baseUrl: string): string {
  try {
    return hostOf(baseUrl);
  } catch {
    return baseUrl;
  }
}

function OpenRouterSection({ current, onChoose }: { current: string | undefined; onChoose(model: string): Promise<boolean> }) {
  const connected = hasKey(OPENROUTER_KEY_REF);
  const [connectError, setConnectError] = useState<string | null>(null);
  const [connecting, setConnecting] = useState(false);

  const connect = async () => {
    setConnecting(true);
    setConnectError(null);
    try {
      await startOpenRouterConnect();
      // The page is leaving for OpenRouter; nothing more to show.
    } catch (error) {
      setConnectError(`Couldn't start connecting: ${errorMessage(error)}`);
      setConnecting(false);
    }
  };

  return (
    <>
      <p>
        {connected ? <span className="ok">Connected</span> : <span className="muted">Not connected</span>}
      </p>
      <p className="hint">
        Connecting takes you to OpenRouter to approve a key, then back here. The key is kept only in this tab, never saved: after a
        reload or in a new tab, connect again.
      </p>
      {connectError && <p className="error">{connectError}</p>}
      <div className="buttons">
        {connected ? (
          <button type="button" className="ghost" onClick={disconnectOpenRouter}>
            Disconnect
          </button>
        ) : (
          <button type="button" disabled={connecting} onClick={() => void connect()}>
            {connecting ? "Connecting…" : "Connect OpenRouter"}
          </button>
        )}
      </div>
      <OpenRouterModels current={current} onChoose={onChoose} />
    </>
  );
}

function OpenRouterModels({ current, onChoose }: { current: string | undefined; onChoose(model: string): Promise<boolean> }) {
  const [models, setModels] = useState<ModelInfo[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [filter, setFilter] = useState("");
  const [saving, setSaving] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let live = true;
    setLoadError(null);
    // OpenRouter's /models needs no key.
    listModelInfos({ baseUrl: OPENROUTER_BASE_URL, apiKey: "" }).then(
      (infos) => live && setModels(infos),
      (error: unknown) => live && setLoadError(`Couldn't list OpenRouter's models: ${errorMessage(error)}`),
    );
    return () => {
      live = false;
    };
  }, [attempt]);

  const matches = useMemo(() => {
    if (!models) return [];
    const words = filter.toLowerCase().split(/\s+/).filter(Boolean);
    return models.filter((model) => {
      const text = `${model.id} ${model.name ?? ""}`.toLowerCase();
      return words.every((word) => text.includes(word));
    });
  }, [models, filter]);

  const choose = async (id: string) => {
    setSaving(id);
    await onChoose(id);
    setSaving(null);
  };

  return (
    <div className="field">
      <label htmlFor="openrouter-filter">Model</label>
      {current && (
        <p className="hint">
          Chosen: <strong>{current}</strong>
        </p>
      )}
      {loadError ? (
        <>
          <p className="error">{loadError}</p>
          <div className="buttons">
            <button type="button" className="ghost" onClick={() => setAttempt((n) => n + 1)}>
              Try again
            </button>
          </div>
        </>
      ) : models === null ? (
        <p className="muted">Loading OpenRouter's models…</p>
      ) : (
        <>
          <input
            id="openrouter-filter"
            type="search"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
            placeholder="Filter by name or id, e.g. claude sonnet"
            autoComplete="off"
          />
          <p className="hint">
            {matches.length > SHOWN_MODELS
              ? `Showing ${SHOWN_MODELS} of ${matches.length} matches; type to narrow them.`
              : `${matches.length} ${matches.length === 1 ? "match" : "matches"}.`}
          </p>
          <ul className="models">
            {matches.slice(0, SHOWN_MODELS).map((model) => (
              <li key={model.id}>
                <button
                  type="button"
                  aria-pressed={model.id === current}
                  disabled={saving !== null}
                  onClick={() => void choose(model.id)}
                >
                  <span className="name">{model.name ?? model.id}</span>
                  <span className="details">
                    {model.id}
                    {priceText(model)}
                  </span>
                </button>
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  );
}

/** " · $3.00 / $15.00 per 1M tokens (in / out)", or "" when the price isn't listed. */
function priceText(model: ModelInfo): string {
  const prices = tokenPrices(model);
  if (!prices) return "";
  if (prices.promptPerToken === 0 && prices.completionPerToken === 0) return " · free";
  return ` · ${formatDollars(prices.promptPerToken * 1e6)} / ${formatDollars(prices.completionPerToken * 1e6)} per 1M tokens (in / out)`;
}

function OtherProviderForm({ settings, onSave }: { settings: Settings; onSave(patch: WebSettingsPatch): Promise<boolean> }) {
  const theirs = !usesOpenRouter(settings) && !!settings.baseUrl;
  const [baseUrl, setBaseUrl] = useState(theirs ? (settings.baseUrl ?? "") : "");
  // The key this address was last saved with is still in memory (never anywhere else): show it so Save keeps it.
  const [keyField, setKeyField] = useState(() => keyFieldFor({ key: "", baseUrl: "" }, baseUrl));
  const apiKey = keyField.key;
  const [model, setModel] = useState(theirs ? (settings.model ?? "") : "");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [listing, setListing] = useState<{ status: "idle" | "loading" | "done" | "failed"; models: string[]; message?: string }>({
    status: "idle",
    models: [],
  });
  const listed = useRef("");
  const listRun = useRef(0);

  /** Offer the provider's /models when its address (or key) is filled in; a failure only says so. */
  const listModels = async () => {
    const url = baseUrl.trim();
    if (!url || baseUrlProblem(url)) return;
    setKeyField((field) => keyFieldUsedAt(field, url));
    const signature = `${url}\n${apiKey}`;
    if (signature === listed.current) return;
    listed.current = signature;
    const run = ++listRun.current;
    setListing({ status: "loading", models: [] });
    try {
      const infos = await listModelInfos({ baseUrl: url, apiKey: apiKey.trim() });
      if (run !== listRun.current) return;
      setListing({ status: "done", models: infos.map((info) => info.id) });
    } catch (e) {
      if (run !== listRun.current) return;
      setListing({ status: "failed", models: [], message: errorMessage(e) });
    }
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const url = baseUrl.trim();
    const problem = url === "" ? "Enter the provider's base URL." : baseUrlProblem(url);
    if (problem) {
      setError(problem);
      return;
    }
    if (!model.trim()) {
      setError("Enter a model.");
      return;
    }
    setError(null);
    setBusy(true);
    setKeyField((field) => keyFieldUsedAt(field, url));
    const key = apiKey.trim();
    if (key) setKey(PASTED_KEY_REF, key, url);
    else forgetKey(PASTED_KEY_REF);
    await onSave({ baseUrl: url, model: model.trim(), apiKeyEnv: key ? PASTED_KEY_REF : undefined });
    setBusy(false);
  };

  return (
    <form onSubmit={(e) => void submit(e)}>
      <p className="hint">
        Any OpenAI-compatible provider, as long as it accepts requests from a web page (CORS); many don't. A local Ollama needs this
        page's address in its allowed origins: start it with <code>OLLAMA_ORIGINS={location.origin}</code>.
      </p>
      <div className="field">
        <label htmlFor="provider-base-url">Base URL</label>
        <input
          id="provider-base-url"
          type="url"
          value={baseUrl}
          onChange={(e) => {
            const next = e.target.value;
            setBaseUrl(next);
            setKeyField((field) => keyFieldFor(field, next));
          }}
          onBlur={() => void listModels()}
          placeholder="http://127.0.0.1:11434/v1"
          autoComplete="off"
        />
      </div>
      <div className="field">
        <label htmlFor="provider-api-key">API key</label>
        <input
          id="provider-api-key"
          type="password"
          value={apiKey}
          onChange={(e) => setKeyField({ key: e.target.value, baseUrl })}
          onBlur={() => void listModels()}
          placeholder="Leave blank if the provider needs none"
          autoComplete="off"
        />
        <p className="hint">Kept only in this tab, never saved: enter it again after a reload, or for another base URL.</p>
      </div>
      <div className="field">
        <label htmlFor="provider-model">Model</label>
        <input
          id="provider-model"
          value={model}
          onChange={(e) => setModel(e.target.value)}
          list="provider-models"
          placeholder="llama3.1"
          autoComplete="off"
        />
        <datalist id="provider-models">
          {listing.models.map((id) => (
            <option key={id} value={id} />
          ))}
        </datalist>
        {listing.status === "loading" && <p className="hint">Listing the provider's models…</p>}
        {listing.status === "done" && (
          <p className="hint">
            {listing.models.length === 0 ? "The provider listed no models." : `${listing.models.length} models listed; start typing to pick one.`}
          </p>
        )}
        {listing.status === "failed" && <p className="hint">Couldn't list the provider's models ({listing.message}). You can still type one.</p>}
      </div>
      {error && <p className="error">{error}</p>}
      <div className="buttons">
        <button type="submit" disabled={busy}>
          {busy ? "Saving…" : "Use this provider"}
        </button>
      </div>
    </form>
  );
}
