import { createHash } from "node:crypto";
import {
  APP_OFFICIAL_PRICE_CARDS,
  APP_PRICE_REGISTRY_MANIFEST,
  priceCodexUsageEvent,
} from "@app-usagemonitor/accounting";

// Each companion and its workers keep one immutable tariff for their lifetime.
// Keep the registered card identifiers for context and speed evidence. The
// registry version distinguishes local calculations using different rates.
export function localBillingRegistry(policy) {
  if (!policy || typeof policy !== "object" || Array.isArray(policy)
      || Object.keys(policy).length !== 2
      || !["longContext", "astraThird"].every(key => Object.hasOwn(policy, key) && typeof policy[key] === "boolean")) {
    throw new TypeError("Invalid API billing policy");
  }
  const { longContext, astraThird } = policy;
  if (longContext && !astraThird) {
    return { cards: APP_OFFICIAL_PRICE_CARDS, manifest: APP_PRICE_REGISTRY_MANIFEST };
  }
  const cards = Object.freeze(APP_OFFICIAL_PRICE_CARDS.map(card => {
    const flat = !longContext && card.metadata.total_input_context_band === "long";
    const third = astraThird && card.model === "gpt-6.3-astra" && card.service_tier === "standard";
    if (!flat && !third) return card;
    const rates = flat ? APP_OFFICIAL_PRICE_CARDS.filter(other =>
      other.metadata.total_input_context_band === "short" && other.provider === card.provider
      && other.model === card.model && other.region === card.region && other.service_tier === card.service_tier
      && (!other.effective.from || other.effective.from <= card.effective.from)
      && (!other.effective.to || other.effective.to >= card.effective.to)) : [card];
    if (rates.length !== 1) throw new Error("Missing matching short-context card");
    const components = card.components.map(item => {
      if (item.unit !== "token") return item;
      const rate = rates[0].components.find(row => row.usage_component === item.usage_component && row.unit === item.unit);
      if (!rate || (third && rate.price.per !== "1000000")) throw new Error("Invalid local token rate");
      // Scale the denominator so repeating unit prices never require rounding.
      return Object.freeze({ ...item, price: third
        ? Object.freeze({ ...rate.price, per: "3000000" }) : rate.price });
    });
    const metadata = { ...card.metadata, pricing_basis: "local_api_price_estimate",
      ...(third ? { temporary_price_adjustment: Object.freeze({ numerator: "1", denominator: "3" }) } : {}),
      coverage_note: [
        flat && "Short-context rates applied to the long band.",
        third && "Local estimate uses one third of Standard token rates. Tool prices are unchanged.",
      ].filter(Boolean).join(" ") };
    return Object.freeze({ ...card, metadata: Object.freeze(metadata), components: Object.freeze(components) });
  }));
  const manifest = Object.freeze({
    ...APP_PRICE_REGISTRY_MANIFEST,
    version: APP_PRICE_REGISTRY_MANIFEST.version + (longContext ? "-banded" : "-flat") + (astraThird ? "-third" : "-full"),
    sha256: createHash("sha256").update(JSON.stringify(cards)).digest("hex"),
    priceBasis: "local_api_price_estimate",
    temporaryAdjustments: Object.freeze(cards.filter(card => card.metadata.temporary_price_adjustment)
      .map(card => Object.freeze({
        model: card.model, serviceTier: card.service_tier, contextBand: card.metadata.total_input_context_band,
        source: card.source, adjustment: card.metadata.temporary_price_adjustment,
      }))),
  });
  return { cards, manifest };
}

const encoded = process.env.USAGE_MONITOR_BILLING_POLICY;
const registry = localBillingRegistry(encoded === undefined
  ? { longContext: true, astraThird: false } : JSON.parse(encoded));
export const localPriceManifest = registry.manifest;

export function priceLocalUsageEvent(event, options) {
  if (registry.cards === APP_OFFICIAL_PRICE_CARDS) return priceCodexUsageEvent(event, options);
  const result = priceCodexUsageEvent(event, { ...options, priceCards: registry.cards });
  return { ...result, registry: localPriceManifest };
}
