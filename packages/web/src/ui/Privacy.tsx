/**
 * The privacy page, at /privacy (`main.tsx`): a page of its own that needs no
 * sign-in, and what the client metadata gives the account's own sign-in
 * screen as the app's policy (`policy_uri`). Keep it true: change it with what the
 * app stores or sends.
 */
import { Sprite } from "./Sprite.tsx";

export function Privacy() {
  return (
    <>
      <header>
        <Sprite name="wordmark" scale={2} label="Scribe" />
      </header>
      <main>
        <h1>Privacy</h1>
        <p>
          Scribe runs entirely in your browser. There is no Scribe server that holds your campaigns or keys, no
          analytics, and no ads.
        </p>

        <h2>In your account</h2>
        <p>
          Your campaigns, session notes, conversations with Scribe, one-shots, the text of the PDFs you add, your
          settings, and which campaigns you opened last are stored in a private space in your own AT Protocol account
          (such as a Bluesky account). They aren't public. You can read them, and so can any app you allow to. The
          company or person hosting your account can read them too: they are not end-to-end encrypted.
        </p>

        <h2>In this browser</h2>
        <ul>
          <li>Your sign-in, until it expires or you sign out.</li>
          <li>Copies of your larger files, so they load quickly. Signing out removes them.</li>
          <li>
            Your model provider's key, in this tab's memory only. It is never saved, so reloading or closing the tab
            forgets it.
          </li>
          <li>
            Which pages you visited, in the browser's own history. Campaigns and plans appear there as a code, not by
            name.
          </li>
          <li>PDFs you add are read here and never leave your device. Only their text is stored in your account.</li>
        </ul>

        <h2>Sent to others</h2>
        <ul>
          <li>
            <strong>The model provider you choose</strong> gets your messages and whatever Scribe needs to answer them:
            your campaign and session notes, and pages from your sources. Their privacy policy covers what they do with
            it. With a model on your own computer, those messages stay on it.
          </li>
          <li>
            <strong>Bluesky's servers</strong> look up the handle you type to sign in, wherever your account is hosted.
          </li>
          <li>
            <strong>The PLC directory</strong> (plc.directory), the AT Protocol's public list of accounts, is asked
            where your account is hosted.
          </li>
          <li>
            <strong>OpenRouter</strong> is asked for its list of models when you open the Model page, even if you use
            another provider. Nothing about you or your campaigns goes with the request, but it sees ordinary visit
            details such as your IP address.
          </li>
          <li>
            <strong>Cloudflare</strong> delivers this site, so it sees ordinary visit details such as your IP address.
            It never sees your campaigns.
          </li>
        </ul>

        <h2>This is early software</h2>
        <p>
          Private spaces are a beta feature of the AT Protocol. They may change, and files could be lost. Download a
          copy now and then, from Your data.
        </p>

        <h2>Deleting</h2>
        <p>
          A campaign, session, character or one-shot you delete goes to a trash folder in the same space, and stays
          there until you choose Empty trash in Your data.
        </p>
        <p>
          Sign in, open Your data, and choose Delete everything. That deletes the whole space from your account. Your
          account's host may keep backups for a while under its own policy, and your model provider keeps what it was
          already sent under theirs.
        </p>
        <p>
          <a href="/">Go to Scribe</a>
        </p>
      </main>
    </>
  );
}
