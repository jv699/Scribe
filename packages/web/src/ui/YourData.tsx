/**
 * The Your data page: download everything as a zip, or delete everything.
 * What goes in the zip is `data/export.ts`; deleting is `OpenedSpace.deleteAll`
 * and then a sign-out, both run by the app through `onDelete`. The app keeps
 * the user on this page meanwhile, so a failure is always shown here.
 */
import { useEffect, useRef, useState, type FormEvent } from "react";
import { errorMessage, plural } from "@scribe/core/format.ts";
import { DELETE_WORD, deleteConfirmed } from "../data/delete.ts";
import { exportFileName, exportWorkspace } from "../data/export.ts";
import { zipParts } from "../data/zip.ts";
import type { OpenedSpace } from "../storage.ts";

/** Hand the browser a file to save. */
function saveFile(name: string, parts: Uint8Array[]): void {
  const url = URL.createObjectURL(new Blob(parts as Uint8Array<ArrayBuffer>[], { type: "application/zip" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = name;
  link.click();
  // The browser has to have started reading it first.
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

export function YourData({ space, account, onDelete }: { space: OpenedSpace; account: string; onDelete: () => Promise<void> }) {
  const mounted = useRef(true);
  /** Stops the export being collected. */
  const collecting = useRef<AbortController | null>(null);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      collecting.current?.abort();
    };
  }, []);

  const [exporting, setExporting] = useState(false);
  const [exported, setExported] = useState<string | null>(null);
  const [exportError, setExportError] = useState<string | null>(null);
  const [failed, setFailed] = useState<string[]>([]);

  const [asking, setAsking] = useState(false);
  const [typed, setTyped] = useState("");
  const [deleting, setDeleting] = useState(false);
  const [deleteError, setDeleteError] = useState<string | null>(null);

  const download = async () => {
    setExporting(true);
    setExported(null);
    setExportError(null);
    setFailed([]);
    const controller = new AbortController();
    collecting.current = controller;
    try {
      // Another device may have added files since this page listed them.
      await space.refresh();
      const result = await exportWorkspace(space.workspace, controller.signal);
      // Left the page meanwhile: a download now would come out of nowhere.
      if (!mounted.current) return;
      setFailed(result.failed);
      if (result.files === 0) {
        if (result.failed.length === 0) setExported("There is nothing to download yet.");
        return;
      }
      const name = exportFileName(new Date());
      saveFile(name, zipParts(result.entries));
      setExported(`${name} has ${plural(result.files, "file")}.`);
    } catch (error) {
      if (mounted.current) setExportError(`Couldn't make the download: ${errorMessage(error)}`);
    } finally {
      if (mounted.current) setExporting(false);
    }
  };

  const remove = async (event: FormEvent) => {
    event.preventDefault();
    if (!deleteConfirmed(typed) || deleting) return;
    setDeleting(true);
    setDeleteError(null);
    try {
      await onDelete();
    } catch (error) {
      if (mounted.current) setDeleteError(`Couldn't delete everything: ${errorMessage(error)}`);
    } finally {
      if (mounted.current) setDeleting(false);
    }
  };

  return (
    <section className="your-data">
      <h1>Your data</h1>
      <p>
        Everything Scribe keeps for you is in a private space in your own account, {account}.{" "}
        <a href="/privacy" target="_blank" rel="noreferrer">
          What is stored where
        </a>
      </p>

      <h2>Download everything</h2>
      <p>
        A zip of all your campaigns, one-shots and source text, as the plain markdown files they are. To carry on in
        the terminal app, put its Scribe folder in your home folder; if you already have one there, move what's inside
        it across instead.
      </p>
      {exportError && <p className="error">{exportError}</p>}
      {failed.length > 0 && (
        <div className="error">
          <p>{plural(failed.length, "file")} couldn't be read and won't be in the zip. Try again before deleting anything.</p>
          <ul>
            {failed.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
        </div>
      )}
      {exported && <p className="ok">{exported}</p>}
      <div className="buttons">
        <button type="button" disabled={exporting || deleting} onClick={() => void download()}>
          {exporting ? "Collecting your files…" : "Download zip"}
        </button>
      </div>

      <h2>Delete everything</h2>
      <p>
        Deletes the whole space: every campaign, session, conversation, one-shot and source, on every device. Your
        account itself isn't touched. This can't be undone, so download a copy first if you might want one.
      </p>
      {!asking && (
        <div className="buttons">
          <button type="button" className="ghost" disabled={exporting} onClick={() => setAsking(true)}>
            Delete everything…
          </button>
        </div>
      )}
      {asking && (
        <form className="panel" onSubmit={(e) => void remove(e)}>
          <div className="field">
            <label htmlFor="delete-confirm">Type “{DELETE_WORD}” to delete everything Scribe stored in {account}</label>
            <input
              id="delete-confirm"
              autoFocus
              autoComplete="off"
              autoCapitalize="none"
              value={typed}
              disabled={deleting}
              onChange={(e) => setTyped(e.target.value)}
            />
          </div>
          {deleteError && <p className="error">{deleteError}</p>}
          <div className="buttons">
            <button type="submit" disabled={!deleteConfirmed(typed) || deleting || exporting}>
              {deleting ? "Deleting…" : "Delete everything"}
            </button>
            <button
              type="button"
              className="ghost"
              disabled={deleting}
              onClick={() => {
                setAsking(false);
                setTyped("");
                setDeleteError(null);
              }}
            >
              Cancel
            </button>
          </div>
        </form>
      )}
    </section>
  );
}
