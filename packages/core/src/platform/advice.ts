/**
 * What to tell the user to change when a model provider can't be used. Where
 * that is changed (a Settings screen and environment variables, a page of the
 * web app) is the host's to say, so it installs its words here. Until it does,
 * core says only what went wrong.
 */
export interface ProviderAdvice {
  /**
   * Goes before the provider's own words when it answers 401 or 403: `ref` is
   * the key's reference (undefined: none chosen), `set` whether it held a key.
   * A 403 needn't be about the key: OpenRouter also answers it to a message
   * its moderation flagged.
   */
  keyRefused(refusal: { ref: string | undefined; set: boolean; status: number }): string;
  /** Follows "Couldn't reach <base URL>." */
  unreachable: string;
}

const PLAIN_ADVICE: ProviderAdvice = {
  keyRefused: () => "The provider refused the request.",
  unreachable: "Check its address and that it is running.",
};

let current: ProviderAdvice = PLAIN_ADVICE;

/** Install the host's advice; call once at startup, with its key source. */
export function setProviderAdvice(advice: ProviderAdvice): void {
  current = advice;
}

export function providerAdvice(): ProviderAdvice {
  return current;
}
