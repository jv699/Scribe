/**
 * What a provider lists about a model (its name, context size and prices), for
 * a chat's header. Each provider is asked once, and the answer kept: every
 * chat that opens wants it.
 */
import { errorFields, log } from "../platform/logger.ts";
import { listModelInfos, resolveProvider, type ProviderFields } from "./openai.ts";
import type { ModelInfo } from "./types.ts";

const listings = new Map<string, Promise<ModelInfo[]>>();

/** Undefined when the provider doesn't list the model, or can't be asked; the next call then asks it again. */
export async function modelInfoFor(fields: ProviderFields): Promise<ModelInfo | undefined> {
  const { baseUrl, apiKey, model } = resolveProvider(fields);
  let listing = listings.get(baseUrl);
  if (!listing) {
    listing = listModelInfos({ baseUrl, apiKey }).catch((error: unknown) => {
      // The header just goes without the name and prices, so only the log says why.
      log("models.listing-failed", errorFields(error));
      return [];
    });
    listings.set(baseUrl, listing);
  }
  const info = (await listing).find((candidate) => candidate.id === model);
  if (!info && listings.get(baseUrl) === listing) listings.delete(baseUrl);
  return info;
}
