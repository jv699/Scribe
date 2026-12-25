/**
 * How a reply ended, when it isn't simply finished: cut off part way, or empty.
 * Both arrive as an ordinary, successful response, so nothing else says so.
 */

/** Why a reply stopped before its end: the model's length limit, or the provider's content filter. */
export type CutOff = "length" | "filter";

/** What a provider's `finish_reason` says of the reply; undefined when it finished, or when the reason isn't one known. */
export function cutOffFrom(finishReason: string | undefined): CutOff | undefined {
  if (finishReason === "length") return "length";
  if (finishReason === "content_filter") return "filter";
  return undefined;
}

/** What to say below a reply that was cut off. */
export function cutOffNote(cutOff: CutOff): string {
  return cutOff === "length"
    ? "Cut off: the reply reached the model's length limit. Ask Scribe to go on from there."
    : "Cut off: the provider's content filter stopped this reply.";
}

/** The model ended its turn with no text and no tool call, so there is no answer to show, save or send back. */
export class EmptyReplyError extends Error {
  /** `afterTools`: tools already ran for this message, so sending it again could do their work twice. */
  constructor(cutOff?: CutOff, afterTools = false) {
    super(
      afterTools
        ? `${
            cutOff === "length"
              ? "The model reached its length limit before it wrote a closing reply."
              : cutOff === "filter"
                ? "The provider's content filter stopped the closing reply."
                : "The model stopped without a closing reply."
          } What it did before that is kept, so check it before asking for the same thing again.`
        : cutOff === "length"
        ? "The model reached its length limit before it wrote any reply. A lower reasoning effort or a smaller request may leave it room."
        : cutOff === "filter"
          ? "The provider's content filter stopped the reply before any of it arrived."
          : "The model sent an empty reply. Send your message again, or try another model.",
    );
    this.name = "EmptyReplyError";
  }
}
