import type { ModelInfo, UsageInfo } from "./types.ts";

/** Both per-token prices; a model with only one listed can't be costed. */
export interface TokenPrices {
  promptPerToken: number;
  completionPerToken: number;
}

/** A model's prices, or undefined when its provider doesn't publish both. */
export function tokenPrices(info: ModelInfo | undefined): TokenPrices | undefined {
  const pricing = info?.pricing;
  if (pricing?.promptPerToken === undefined || pricing.completionPerToken === undefined) return undefined;
  return { promptPerToken: pricing.promptPerToken, completionPerToken: pricing.completionPerToken };
}

/** What one request cost. An estimate: provider discounts for cached context aren't known here. */
export function usageCost(prices: TokenPrices, usage: UsageInfo): number {
  return usage.promptTokens * prices.promptPerToken + usage.completionTokens * prices.completionPerToken;
}
