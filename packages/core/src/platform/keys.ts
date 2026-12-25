/**
 * Where API keys come from. Core never reads the environment: a provider's
 * `apiKeyEnv` (and the names key variable) is only a reference, and the host
 * says what it holds — the terminal app looks it up in the environment, the
 * web app in its tab's memory. Until a host installs a source, there are no
 * keys at all.
 */
export interface KeySource {
  /**
   * The key `ref` names, or undefined when it names nothing. An empty string
   * is a set but empty value. `baseUrl` is the provider the key is to be sent
   * to, for a host that holds each key for one address only.
   */
  get(ref: string, baseUrl?: string): string | undefined;
}

const NO_KEYS: KeySource = { get: () => undefined };

let source: KeySource = NO_KEYS;

/** Install the host's key source; call once at startup, before any provider is built. */
export function setKeySource(next: KeySource): void {
  source = next;
}

/** What `ref` holds in the installed key source, for a request to `baseUrl`. */
export function keyFor(ref: string, baseUrl?: string): string | undefined {
  return source.get(ref, baseUrl);
}
