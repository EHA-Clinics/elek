/**
 * OpenRouter provider-routing passthrough (EHAC-2280, AC #2).
 *
 * elek has no OpenRouter HTTP client — it spawns the `pi` CLI and reads a JSON
 * event stream — so there is no request body here to thread a `provider` object
 * into. pi's own surface is used instead: `models.json` ->
 * `providers.openrouter.modelOverrides[<model>].compat.openRouterRouting`, which
 * pi documents as "sent as-is in the `provider` field of the OpenRouter API
 * request" (`docs/models.md:458`).
 *
 * That route was verified empirically before this module was written (T1 spike,
 * `260821-t38-SPIKE-FINDINGS.md`): with the override configured, the outgoing
 * payload carried a `provider` object deep-equal to it — observed BOTH at pi's
 * `before_provider_request` hook and independently at the receiving server. Without
 * it, no `provider` key was present. `PI_OFFLINE=1`, which elek forces, does not
 * suppress `models.json` merging.
 *
 * WHY THE PARSER FAILS CLOSED. This input can only ever loosen or misdirect
 * routing, and its effect is invisible in the logs: a malformed or misspelled value
 * yields a perfectly green run with the guardrail silently absent. That is the
 * failure mode `parseStallTimeoutSecondsInput` already refuses for the watchdog, for
 * the same reason. A configuration error must be reported before any model runs.
 *
 * DELIBERATELY NOT SUPPORTED: `order` + `allow_fallbacks: false` endpoint pinning.
 * It converts a latency problem into an availability problem and OpenRouter advises
 * against it. `order` remains in the allowlist because it is a documented routing
 * key and callers may have a considered reason; nothing here encourages it.
 */

import { parseDocument } from "yaml";
import { normalizeReasoningModel } from "./openrouter-reasoning.js";
import { mkdirSync, writeFileSync } from "fs";
import { join } from "path";

/**
 * The thirteen documented OpenRouter provider-routing keys.
 * https://openrouter.ai/docs/guides/routing/provider-selection
 */
export const OPENROUTER_ROUTING_KEYS = [
  "order",
  "allow_fallbacks",
  "require_parameters",
  "data_collection",
  "only",
  "ignore",
  "quantizations",
  "sort",
  "max_price",
  "preferred_min_throughput",
  "preferred_max_latency",
  "zdr",
  "enforce_distillable_text",
] as const;

const ALLOWED = new Set<string>(OPENROUTER_ROUTING_KEYS);

/**
 * Parse `openrouter_provider_preferences`, failing closed.
 *
 * An EMPTY value is not a misconfiguration — it is the documented default, and the
 * documented default is "send nothing", i.e. exactly today's behaviour.
 *
 * @throws {Error} on unparseable JSON, on a non-object, or on any key outside the
 *   documented routing allowlist.
 */
export function parseOpenRouterProviderPreferences(
  value: string,
): Record<string, unknown> | undefined {
  const normalized = value.trim();
  if (!normalized) return undefined;

  let parsed: unknown;
  try {
    parsed = JSON.parse(normalized);
  } catch (err) {
    throw new Error(
      `Invalid openrouter_provider_preferences input: not valid JSON (${
        err instanceof Error ? err.message : String(err)
      }). Refusing to run: a routing policy that cannot be parsed would leave the review with no ` +
        "guardrail at all, behind a green log line.",
    );
  }

  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(
      `Invalid openrouter_provider_preferences input: expected a JSON OBJECT of routing preferences, ` +
        `got ${Array.isArray(parsed) ? "an array" : parsed === null ? "null" : typeof parsed}.`,
    );
  }

  const unknown = Object.keys(parsed as Record<string, unknown>).filter((k) => !ALLOWED.has(k));
  if (unknown.length > 0) {
    throw new Error(
      `Invalid openrouter_provider_preferences input: unsupported key(s) ${unknown
        .map((k) => `"${k}"`)
        .join(", ")}. ` +
        `Only the documented OpenRouter routing keys are accepted: ${OPENROUTER_ROUTING_KEYS.join(", ")}. ` +
        "This object is sent verbatim in the provider field of the OpenRouter request, so an " +
        "unrecognised key is either a typo or a sampling parameter that does not belong here.",
    );
  }

  return parsed as Record<string, unknown>;
}

export const OPENROUTER_OUTPUT_LIMIT_ENV = "ELEK_OPENROUTER_OUTPUT_LIMIT";

export function parseOpenRouterModelMaxTokens(raw: string): Record<string, number> {
  if (!raw.trim()) return {};
  const invalid = () => new Error(
    "Invalid openrouter_model_max_tokens: expected canonical model IDs mapped to positive safe integers, without duplicate keys.",
  );
  let values: unknown;
  try { values = JSON.parse(raw); } catch { throw invalid(); }
  if (!values || typeof values !== "object" || Array.isArray(values)) throw invalid();
  if (parseDocument(raw, { uniqueKeys: true }).errors.length > 0) throw invalid();
  const limits: Record<string, number> = {};
  for (const [key, value] of Object.entries(values)) {
    const id = normalizeReasoningModel(key);
    if (!/^[a-z0-9~][a-z0-9._~-]*\/[a-z0-9][a-z0-9._:-]*$/.test(id) ||
        typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || Object.hasOwn(limits, id)) {
      throw invalid();
    }
    limits[id] = value;
  }
  return limits;
}

export function outputLimitForModel(limits: Record<string, number> | undefined, model: string): number | undefined {
  const id = normalizeReasoningModel(model);
  return limits && Object.hasOwn(limits, id) ? limits[id] : undefined;
}

/**
 * Build the `models.json` document pi will merge.
 *
 * Always serialises the PARSED value. Interpolating the raw input string would let a
 * caller smuggle arbitrary structure past the allowlist that just validated it.
 */
export function buildModelsJson(
  model: string,
  preferences: Record<string, unknown>,
): Record<string, unknown> {
  return {
    providers: {
      openrouter: {
        modelOverrides: {
          // Keyed by the model id exactly as elek passes it to `pi --model`; elek's
          // model strings are provider-qualified slugs, which is the form the spike
          // exercised.
          [model]: { compat: { openRouterRouting: preferences } },
        },
      },
    },
  };
}

/**
 * Filesystem-safe slug for a model id, so each model gets its own agent directory.
 *
 * Model ids are provider-qualified (`deepseek/deepseek-v4-pro`), so they contain path
 * separators and cannot be used as a directory name unescaped.
 */
export function modelSlug(model: string): string {
  // `.` stays legal because real model ids carry one (`mimo-v2.5-pro`). Stripping it
  // from the ENDS is what keeps the result a single, non-traversing path segment: `/`
  // is already replaced, so the only way out of the parent directory would be a slug
  // that is entirely dots, and that falls through to the literal below.
  const slug = String(model ?? "")
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "")
    .slice(0, 80);
  return slug || "model";
}

/**
 * Write the routing config into a private agent dir under `tmpDir`, returning that
 * dir so the caller can point `PI_CODING_AGENT_DIR` at it.
 *
 * Returns `undefined` — writing nothing — when preferences are unset, so an
 * unconfigured caller keeps today's config resolution byte for byte.
 *
 * A pre-existing agent dir is never written into or mutated: a fresh, private dir is
 * used instead. The caller is expected to warn when it is bypassing an explicitly
 * configured one.
 */
export function writeRoutingConfig(
  tmpDir: string,
  model: string,
  preferences: Record<string, unknown> | undefined,
  _existingAgentDir?: string,
): string | undefined {
  if (!preferences) return undefined;

  // PER-MODEL, and that is load-bearing (EHAC-2294). A council runs its reviewer
  // lenses CONCURRENTLY (`Promise.all` in entrypoints/run.ts), and every lens reaches
  // this function through its own `runPi` call. A single shared `pi-agent` directory
  // therefore had N lenses racing to write ONE `models.json` whose `modelOverrides`
  // holds exactly one key: last writer won, and every lens whose model was not that
  // key ran with NO `provider` object at all — silently, because the input still
  // echoed correctly in the workflow log.
  //
  // Measured on eha_care before this fix: `deepseek-v4-flash` (the `tests` lens, the
  // only lens on that model) kept being served by an endpoint the caller had put in
  // `ignore`, while `deepseek-v4-pro` — used by 4 of 6 lenses and so the likeliest
  // last writer — did not.
  //
  // Two lenses sharing a model write byte-identical content to the same path, which is
  // harmless; lenses with different models can no longer collide.
  const agentDir = join(tmpDir, "pi-agent", modelSlug(model));
  mkdirSync(agentDir, { recursive: true });
  writeFileSync(
    join(agentDir, "models.json"),
    JSON.stringify(buildModelsJson(model, preferences), null, 2),
    "utf-8",
  );
  return agentDir;
}
