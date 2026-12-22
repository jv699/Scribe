import { useState, type FormEvent } from "react";
import type { BrowserOAuthClient } from "@atproto/oauth-client-browser";
import { errorMessage } from "@scribe/core/format.ts";
import { signIn } from "../auth.ts";

export function SignIn({
  client,
  notice,
  done,
}: {
  client: BrowserOAuthClient;
  /** Why the user is back here, when something went wrong. */
  notice?: string | undefined;
  /** What just finished, when that is why. */
  done?: string | undefined;
}) {
  const [handle, setHandle] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!handle.trim()) {
      setError("Enter your handle, such as alice.bsky.social.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await signIn(client, handle);
    } catch (e) {
      setError(`Couldn't start sign-in: ${errorMessage(e)}`);
      setBusy(false);
    }
  };

  return (
    <form onSubmit={(e) => void submit(e)}>
      <h1>Sign in</h1>
      <p>
        Scribe keeps your campaigns in your own AT Protocol account (such as a Bluesky account), in a private space
        only you and the apps you allow can read. Your account's host can read it too.
      </p>
      {done && <p className="ok">{done}</p>}
      {notice && <p className="error">{notice}</p>}
      <div className="field">
        <label htmlFor="handle">Handle</label>
        <input
          id="handle"
          autoComplete="username"
          autoCapitalize="none"
          spellCheck={false}
          placeholder="alice.bsky.social"
          value={handle}
          onChange={(e) => setHandle(e.target.value)}
        />
      </div>
      {error && <p className="error">{error}</p>}
      <div className="buttons">
        <button type="submit" disabled={busy}>
          {busy ? "Leaving for your account…" : "Sign in"}
        </button>
      </div>
    </form>
  );
}
