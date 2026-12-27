/**
 * The Your data page: download everything as a zip, empty the trash, or delete
 * everything. What goes in the zip is `data/export.ts`; deleting everything is
 * `OpenedSpace.deleteAll` and then a sign-out, both run by the app through
 * `onDelete`. The app keeps the user on this page while either deletes
 * (`onHold`), so a failure is always shown here.
 */
import { useEffect, useRef, useState, type FormEvent } from "react";
import { errorMessage, plural } from "@scribe/core/format.ts";
import type { OpenPage } from "../chat/leave.ts";
import { DELETE_WORD, deleteConfirmed, emptyTrashQuestion } from "../data/delete.ts";
import { exportFileName, exportWorkspace } from "../data/export.ts";
import { zipParts } from "../data/zip.ts";
import type { OpenedSpace } from "../storage.ts";
import { saveFile } from "./save-file.ts";

export function YourData({
  space,
  account,
  page,
  onHold,
  onDelete,
}: {
  space: OpenedSpace;
  account: string;
  page: OpenPage;
  /** Keep the user on this page while `work` runs. */
  onHold: (work: () => Promise<void>) => Promise<void>;
  onDelete: () => Promise<void>;
}) {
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

  const [emptying, setEmptying] = useState<"checking" | "deleting" | null>(null);
  const [emptied, setEmptied] = useState<string | null>(null);
  const [emptyError, setEmptyError] = useState<string | null>(null);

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
      saveFile(name, zipParts(result.entries), "application/zip");
      setExported(`${name} has ${plural(result.files, "file")}.`);
    } catch (error) {
      if (mounted.current) setExportError(`Couldn't make the download: ${errorMessage(error)}`);
    } finally {
      if (mounted.current) setExporting(false);
    }
  };

  const emptyTrash = async () => {
    setEmptying("checking");
    setEmptied(null);
    setEmptyError(null);
    try {
      // Something deleted just before coming here may still be on its way to the trash.
      await page.finish();
      // The question says how much goes, and another device may have changed that since.
      await space.refresh();
      if (!mounted.current) return;
      const trash = space.trash();
      if (trash.files === 0) {
        setEmptied("The trash is already empty.");
        return;
      }
      if (!window.confirm(emptyTrashQuestion(trash))) return;
      setEmptying("deleting");
      await onHold(() => page.land(space.emptyTrash()));
      if (mounted.current) setEmptied(`Deleted ${plural(trash.files, "file")} for good.`);
    } catch (error) {
      if (mounted.current) setEmptyError(`Couldn't empty the trash: ${errorMessage(error)}`);
    } finally {
      if (mounted.current) setEmptying(null);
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
        <button type="button" disabled={exporting || deleting || emptying !== null} onClick={() => void download()}>
          {exporting ? "Collecting your files…" : "Download zip"}
        </button>
      </div>

      <h2>Empty the trash</h2>
      <p>
        Campaigns, sessions, characters and one-shots you delete go to a trash folder, which the download includes.
        Emptying it deletes them for good, on every device.
      </p>
      {emptyError && (
        <p className="error" role="alert">
          {emptyError}
        </p>
      )}
      {emptied && <p className="ok">{emptied}</p>}
      <div className="buttons">
        <button type="button" className="ghost danger" disabled={exporting || deleting || emptying !== null} onClick={() => void emptyTrash()}>
          {emptying === "checking" ? "Checking the trash…" : emptying ? "Emptying…" : "Empty trash…"}
        </button>
      </div>

      <h2>Delete everything</h2>
      <p>
        Deletes the whole space: every campaign, session, conversation, one-shot and source, on every device. Your
        account itself isn't touched. This can't be undone, so download a copy first if you might want one.
      </p>
      {!asking && (
        <div className="buttons">
          <button type="button" className="ghost" disabled={exporting || emptying !== null} onClick={() => setAsking(true)}>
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
            <button type="submit" disabled={!deleteConfirmed(typed) || deleting || exporting || emptying !== null}>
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
