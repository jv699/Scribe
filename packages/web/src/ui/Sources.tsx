/**
 * The Sources page: add rulebook PDFs (read in this browser, only their text
 * stored in the Space) and see, refresh, and remove what the library holds.
 * The queue and the wording live in `sources/queue.ts` and
 * `sources/library.ts`; this renders them.
 */
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";
import { errorMessage, formatBytes } from "@scribe/core/format.ts";
import { listSources, listSystems, removeUploadedSource, type SourceDoc } from "@scribe/core/store/sources.ts";
import type { OpenPage } from "../chat/leave.ts";
import { extractInWorker, type ExtractPdf } from "../sources/extract.ts";
import { docDetails, groupBySystem, removeQuestion, systemProblem, uploadLeaveQuestions } from "../sources/library.ts";
import { runUploads, statusText, statusTone, type UploadItem } from "../sources/queue.ts";
import type { OpenedSpace } from "../storage.ts";
import { useLeaveCheck } from "./chat-shell.tsx";

export function Sources({
  space,
  page,
  extract = extractInWorker,
}: {
  space: OpenedSpace;
  page: OpenPage;
  /** How a PDF is read; the extraction worker unless a test passes its own. */
  extract?: ExtractPdf;
}) {
  const fs = space.workspace.sources;
  const [docs, setDocs] = useState<SourceDoc[] | null>(null);
  const [systems, setSystems] = useState<string[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [removeError, setRemoveError] = useState<string | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);

  const [system, setSystem] = useState("");
  const [formError, setFormError] = useState<string | null>(null);
  const [items, setItems] = useState<UploadItem[]>([]);
  const [running, setRunning] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const run = useRef<AbortController | null>(null);
  const mounted = useRef(true);
  const loads = useRef(0);

  useLeaveCheck(page, { questions: () => uploadLeaveQuestions(run.current !== null), unsaved: () => false });

  // Leaving the page stops the upload: the file being read is dropped, the rest never start.
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      run.current?.abort();
    };
  }, []);

  const load = useCallback(async () => {
    const generation = ++loads.current;
    try {
      const [listed, names] = await Promise.all([listSources(fs), listSystems(fs)]);
      if (!mounted.current || generation !== loads.current) return;
      setDocs(listed);
      setSystems(names);
      setLoadError(null);
    } catch (error) {
      if (mounted.current && generation === loads.current) setLoadError(`Couldn't list your sources: ${errorMessage(error)}`);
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

  const upload = async (event: FormEvent) => {
    event.preventDefault();
    if (run.current) return;
    const files = Array.from(fileInput.current?.files ?? []);
    if (files.length === 0) {
      setFormError("Choose one or more PDFs first.");
      return;
    }
    const problem = systemProblem(system);
    if (problem) {
      setFormError(problem);
      return;
    }
    setFormError(null);
    const controller = new AbortController();
    run.current = controller;
    setRunning(true);
    if (fileInput.current) fileInput.current.value = "";
    try {
      await runUploads(fs, files, system.trim(), {
        extract,
        signal: controller.signal,
        land: (save) => page.land(save),
        onChange: (next) => mounted.current && setItems(next),
        onSaved: () => void load(),
      });
    } catch (error) {
      if (mounted.current) setFormError(`The upload stopped: ${errorMessage(error)}`);
    } finally {
      run.current = null;
      if (mounted.current) {
        setRunning(false);
        void load();
      }
    }
  };

  const remove = async (doc: SourceDoc) => {
    if (!window.confirm(removeQuestion(doc))) return;
    setRemoving(doc.cachePath);
    setRemoveError(null);
    try {
      await page.land(removeUploadedSource(fs, doc));
    } catch (error) {
      if (mounted.current) setRemoveError(`Couldn't remove ${doc.title}: ${errorMessage(error)}`);
    } finally {
      if (mounted.current) setRemoving(null);
      await load();
    }
  };

  const groups = docs ? groupBySystem(docs) : [];
  const hasPdfs = docs?.some((doc) => doc.origin === "pdf") ?? false;

  return (
    <section className="sources">
      <h1>Sources</h1>
      <div className="panel sources-about">
        <p>
          A PDF you add is read here, in this browser, and stays on this device. Only its text is saved to your Scribe
          space (your account's private storage), where Scribe's planning chats and the Drafting Table can search it.
        </p>
      </div>

      <form onSubmit={(e) => void upload(e)}>
        <h2>Add PDFs</h2>
        <div className="field">
          <label htmlFor="source-system">Game system</label>
          <input
            id="source-system"
            list="source-systems"
            value={system}
            disabled={running}
            onChange={(e) => setSystem(e.target.value)}
            placeholder="Shadowdark"
          />
          <datalist id="source-systems">
            {systems.map((name) => (
              <option key={name} value={name} />
            ))}
          </datalist>
          <p className="hint">Use the system name your campaigns use, so their chats look here first. Leave it blank for Unsorted.</p>
        </div>
        <div className="field">
          <label htmlFor="source-files">PDFs</label>
          <input id="source-files" ref={fileInput} type="file" accept="application/pdf,.pdf" multiple disabled={running} />
          <p className="hint">To update a document, add the new file again under the same system; it replaces the earlier text.</p>
        </div>
        {formError && <p className="error">{formError}</p>}
        <div className="buttons">
          <button type="submit" disabled={running}>
            {running ? "Uploading…" : "Upload"}
          </button>
          {running && (
            <button type="button" className="ghost" onClick={() => run.current?.abort()}>
              Stop
            </button>
          )}
        </div>
      </form>

      {items.length > 0 && (
        <ul className="uploads" aria-live="polite">
          {items.map((item, i) => (
            <li key={i}>
              <span className="name">{item.name}</span>
              <span className="muted">{formatBytes(item.size)}</span>
              <span className={`upload-status ${statusTone(item.status)}`}>{statusText(item.status)}</span>
            </li>
          ))}
        </ul>
      )}

      <h2>Your library</h2>
      {loadError && <p className="error">{loadError}</p>}
      {removeError && <p className="error">{removeError}</p>}
      {docs === null && !loadError && <p className="muted">Loading…</p>}
      {docs?.length === 0 && <p className="muted">Nothing here yet. Add a rulebook or supplement above, and Scribe's chats can search it.</p>}
      {groups.map((group) => (
        <div key={group.system} className="source-group">
          <h3>{group.system}</h3>
          <ul className="source-docs">
            {group.docs.map((doc) => (
              <li key={doc.cachePath}>
                <div className="source-doc">
                  <span className="name">{doc.title}</span>
                  <span className="details">{docDetails(doc)}</span>
                </div>
                {doc.origin === "upload" && (
                  <button type="button" className="ghost" disabled={removing !== null} onClick={() => void remove(doc)}>
                    {removing === doc.cachePath ? "Removing…" : "Remove"}
                  </button>
                )}
              </li>
            ))}
          </ul>
        </div>
      ))}
      {hasPdfs && <p className="hint">PDFs from the terminal app are managed from its Sources folder, not here.</p>}
      <div className="buttons">
        <button type="button" className="ghost" disabled={running} onClick={() => void refresh()}>
          Refresh
        </button>
      </div>
    </section>
  );
}
