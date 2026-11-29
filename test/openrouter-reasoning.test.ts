import { describe, expect, it } from "bun:test";
import { parseInputs } from "../src/github/context";
import {
  parseReasoningModes, shapeReasoningRequest, validateReasoningSchedule, parseReasoningTelemetry,
  resolveReasoningControl, reasoningBudgets,
} from "../src/openrouter-reasoning";

const mimo = { id: "xiaomi/mimo-v2.5-pro", provider: "openrouter", reasoning: true };
const modes = { [mimo.id]: "enabled" as const };
const payload = { reasoning: { effort: "high", exclude: true }, messages: [], tools: [] };

describe("OpenRouter reasoning contract", () => {
  it("reads the composite INPUT mapping through the real input parser", () => {
    const name = "INPUT_OPENROUTER_MODEL_REASONING_MODES";
    const original = process.env[name];
    try {
      process.env[name] = JSON.stringify(modes);
      expect(parseInputs().openRouterReasoningModes).toEqual(modes);
      process.env[name] = "[]";
      expect(() => parseInputs()).toThrow(/openrouter_model_reasoning_modes/);
    } finally {
      if (original === undefined) delete process.env[name]; else process.env[name] = original;
    }
  });
  it("rejects an output cap that makes its model's effective reasoning budget too large", () => {
    const caps = "INPUT_OPENROUTER_MODEL_MAX_TOKENS";
    const perModel = "INPUT_OPENROUTER_MODEL_REASONING_MODES";
    const global = "INPUT_REASONING_MAX_TOKENS";
    const previous = [caps, perModel, global].map((key) => [key, process.env[key]] as const);
    const glm = "z-ai/glm-5.3-flash";
    try {
      process.env[caps] = JSON.stringify({ [`openrouter/${mimo.id}`]: 8192, [glm]: 16384 });
      process.env[perModel] = JSON.stringify({ [mimo.id]: { mode: "enabled", max_tokens: 8192 } });
      process.env[global] = "4096";
      expect(() => parseInputs()).toThrow(/xiaomi\/mimo-v2\.5-pro.*reasoning.*openrouter_model_max_tokens/);

      process.env[perModel] = JSON.stringify({ [mimo.id]: { mode: "enabled", max_tokens: 4096 } });
      process.env[global] = "17000";
      expect(() => parseInputs()).toThrow(/z-ai\/glm-5\.3-flash.*reasoning.*openrouter_model_max_tokens/);

      process.env[global] = "12000"; // OK: MiMo's smaller per-model budget takes precedence.
      expect(parseInputs().openRouterModelMaxTokens).toEqual({ [mimo.id]: 8192, [glm]: 16384 });
    } finally {
      for (const [key, value] of previous) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
    }
  });

  it("normalizes canonical keys and preserves the empty default", () => {
    expect(parseReasoningModes("")).toEqual({});
    expect(parseReasoningModes('{"openrouter/xiaomi/mimo-v2.5-pro":"enabled"}')).toEqual(modes);
  });

  it.each(['{', '[]', 'null', '"x"', '{"":"enabled"}', '{"x":"enabled"}',
    '{"a/b":"high"}', '{"a/b":true}', '{"a/b":"effort","openrouter/a/b":"enabled"}',
    '{"a/../b":"enabled"}', '{"__proto__":"enabled"}', '{"a/b":"effort","a/b":"enabled"}'])
  ("rejects malformed or ambiguous map %s before execution", (raw) => {
    expect(() => parseReasoningModes(raw)).toThrow(/openrouter_model_reasoning_modes/);
  });

  it("accepts a per-model budget beside the mode, in canonical form", () => {
    const budgeted = parseReasoningModes('{"openrouter/xiaomi/mimo-v2.5-pro":{"mode":"enabled","max_tokens":12000}}');
    expect(budgeted).toEqual({ [mimo.id]: { mode: "enabled", max_tokens: 12000 } });
    expect(resolveReasoningControl(budgeted, "openrouter/xiaomi/mimo-v2.5-pro")).toEqual({ mode: "enabled", maxTokens: 12000 });
    expect(resolveReasoningControl(budgeted, "z-ai/glm-5.3-flash")).toEqual({ mode: "effort" });
    expect(reasoningBudgets(budgeted)).toEqual([12000]);
    expect(reasoningBudgets(modes)).toEqual([]);
    // Same key spelled with and without the prefix, same config: not a conflict.
    expect(parseReasoningModes('{"xiaomi/mimo-v2.5-pro":{"mode":"enabled","max_tokens":1},"openrouter/xiaomi/mimo-v2.5-pro":{"mode":"enabled","max_tokens":1}}'))
      .toEqual({ [mimo.id]: { mode: "enabled", max_tokens: 1 } });
  });

  it.each(['{"a/b":{"mode":"enabled"}}', '{"a/b":{"max_tokens":10}}', '{"a/b":{"mode":"enabled","max_tokens":0}}',
    '{"a/b":{"mode":"enabled","max_tokens":-5}}', '{"a/b":{"mode":"enabled","max_tokens":1.5}}',
    '{"a/b":{"mode":"enabled","max_tokens":"10"}}', '{"a/b":{"mode":"enabled","max_token":10}}',
    '{"a/b":{"mode":"enabled","max_tokens":10,"extra":1}}', '{"a/b":{"mode":"high","max_tokens":10}}',
    '{"a/b":{"mode":"enabled","max_tokens":10},"openrouter/a/b":{"mode":"enabled","max_tokens":20}}',
    '{"a/b":"enabled","openrouter/a/b":{"mode":"enabled","max_tokens":20}}'])
  ("rejects a malformed or conflicting per-model budget %s", (raw) => {
    expect(() => parseReasoningModes(raw)).toThrow(/openrouter_model_reasoning_modes/);
  });

  it("caps ONLY the budgeted model and leaves its neighbours on named effort", () => {
    const glm = { id: "z-ai/glm-5.3-flash", provider: "openrouter", reasoning: true };
    const budgeted = parseReasoningModes(JSON.stringify({ [mimo.id]: { mode: "enabled", max_tokens: 12000 } }));
    const results = [mimo, glm].map((model) =>
      shapeReasoningRequest(payload, { model, modes: budgeted, thinking: "high", requestedThinking: "high" }));
    expect(results[0].reasoning.effectiveControl).toBe("max-tokens");
    expect(results[0].reasoning.maxTokens).toBe(12000);
    expect(results[0].reasoning.configuredMode).toBe("enabled");
    expect(results[0].payload?.reasoning).toEqual({ exclude: true, max_tokens: 12000 });
    expect(results[1].reasoning.effectiveControl).toBe("named-effort");
    expect(results[1].reasoning.effort).toBe("high");
    expect(results[1].payload).toBeUndefined();
  });

  it("lets a per-model budget override the global one, and the global one still applies elsewhere", () => {
    const glm = { id: "z-ai/glm-5.3-flash", provider: "openrouter", reasoning: true };
    const budgeted = parseReasoningModes(JSON.stringify({ [mimo.id]: { mode: "enabled", max_tokens: 12000 } }));
    const forMimo = shapeReasoningRequest(payload, { model: mimo, modes: budgeted, thinking: "high", requestedThinking: "high", maxTokens: 500 });
    const forGlm = shapeReasoningRequest(payload, { model: glm, modes: budgeted, thinking: "high", requestedThinking: "high", maxTokens: 500 });
    expect(forMimo.reasoning.maxTokens).toBe(12000);
    expect(forGlm.reasoning.maxTokens).toBe(500);
  });

  it("keeps unconfigured effort payload identity and reports the actual effort", () => {
    const result = shapeReasoningRequest(payload, { model: mimo, modes: {}, thinking: "high", requestedThinking: "high" });
    expect(result.payload).toBeUndefined();
    expect(result.reasoning).toMatchObject({ configuredMode: "effort", effectiveControl: "named-effort", effort: "high", adapted: false });
  });

  it("reports requested high as provider-default after binary adaptation", () => {
    const result = shapeReasoningRequest(payload, { model: mimo, modes, thinking: "high", requestedThinking: "high" });
    expect(result.payload).toEqual({ ...payload, reasoning: { exclude: true, enabled: true } });
    expect(result.reasoning).toEqual({ requestedThinking: "high", piThinking: "high", configuredMode: "enabled", effectiveControl: "provider-default", adapted: true });
    expect(payload.reasoning.effort).toBe("high");
  });

  it("uses the supported output-token parameter for enabled models without changing the limit", () => {
    const original = { ...payload, max_completion_tokens: 131072 };
    for (const thinking of ["high", "off"]) {
      const result = shapeReasoningRequest(original, { model: mimo, modes, thinking, requestedThinking: thinking });
      expect(result.payload?.max_tokens).toBe(131072);
      expect(result.payload).not.toHaveProperty("max_completion_tokens");
      expect(result.payload?.reasoning).toEqual(thinking === "off" ? undefined : { exclude: true, enabled: true });
    }
    expect(original.max_completion_tokens).toBe(131072);
    expect(shapeReasoningRequest(original, { model: mimo, modes: {}, thinking: "high", requestedThinking: "high" }).payload).toBeUndefined();
  });

  it("uses one cap control in either mode", () => {
    for (const configuredModes of [{}, modes]) {
      const result = shapeReasoningRequest({ reasoning: { effort: "high", enabled: true, exclude: true } }, {
        model: mimo, modes: configuredModes, thinking: "high", requestedThinking: "high", maxTokens: 64,
      });
      expect(result.payload).toEqual({ reasoning: { exclude: true, max_tokens: 64 } });
      expect(result.reasoning).toMatchObject({ effectiveControl: "max-tokens", maxTokens: 64, adapted: true });
    }
  });

  it("omits binary off but preserves Pi's effort-mode off payload", () => {
    for (const configuredModes of [{}, modes]) {
      const original = { reasoning: { effort: "none" }, messages: [] };
      const result = shapeReasoningRequest(original, { model: mimo, modes: configuredModes, thinking: "off", requestedThinking: "off" });
      expect(result.payload).toEqual(configuredModes === modes ? { messages: [] } : undefined);
      expect(result.reasoning.effectiveControl).toBe("off");
    }
  });

  it("respects non-reasoning metadata and other providers", () => {
    for (const model of [{ ...mimo, reasoning: false }, { ...mimo, provider: "other" }]) {
      expect(shapeReasoningRequest(payload, { model, modes, thinking: "high", requestedThinking: "high" }).payload).toBeUndefined();
    }
  });

  it("rejects an off setting anywhere in the effective capped schedule", () => {
    expect(() => validateReasoningSchedule(64, ["high", "off"])).toThrow(/reasoning_max_tokens/);
    expect(() => validateReasoningSchedule(undefined, ["off"])).not.toThrow();
    expect(() => validateReasoningSchedule(64, ["high", "max"])).not.toThrow();
  });

  it("resolves independent modes from each current model without shared mutable state", () => {
    const models = [mimo, { ...mimo, id: "deepseek/deepseek-v4-pro" }, mimo];
    const results = models.map((model) => shapeReasoningRequest(payload, { model, modes, thinking: "high", requestedThinking: "high" }));
    expect(results.map((r) => r.reasoning.effectiveControl)).toEqual(["provider-default", "named-effort", "provider-default"]);
  });

  it("rejects invalid telemetry and exposes only the fixed control fields", () => {
    const record = shapeReasoningRequest(payload, { model: mimo, modes, thinking: "high", requestedThinking: "high" }).reasoning;
    const encode = (value: unknown) => `ELEK_REASONING:${JSON.stringify(value)}`;
    expect(parseReasoningTelemetry(encode({ ...record, rawReasoning: "must not escape" }))).toEqual(record);
    expect(parseReasoningTelemetry(encode({ ...record, effectiveControl: "max-tokens", maxTokens: -1 }))).toBeUndefined();
    expect(parseReasoningTelemetry(encode({ ...record, effectiveControl: "named-effort" }))).toBeUndefined();
    expect(parseReasoningTelemetry("ELEK_REASONING:{")).toBeUndefined();
  });
});
