import { describe, expect, it, spyOn } from "bun:test";
import { CumulativeServingRate, withIgnoredServingProviders } from "../src/slow-serving";
import { OpenRouterGenerations } from "../src/openrouter-generation";
import { executeLensWithRetry } from "../src/review/lens-execution";
import { executeSynthesisWithFailover } from "../src/review/synthesis-execution";
import { assessSerialBudget } from "../src/review/serial-budget";
import { evaluateCouncilPolicy } from "../src/review/council-policy";
import { resolveLensRetry, selectFailoverModel } from "../src/review/strategy";
import type { PiRunResult } from "../src/types";

const model = { provider: "openrouter", model: "deepseek/deepseek-v4.1-flash-1017", label: "audit" };
const fallback = { provider: "openrouter", model: "z-ai/glm-5.3", label: "fallback" };
const slow = (provider = "cohere"): PiRunResult => ({
  conclusion: "failure", output: "slow", durationSeconds: 300, turnsUsed: 5,
  providerRetries: 0, costUsd: 0,
  usage: { inputTokens: 10, outputTokens: 6000, estimated: false, modelLabel: model.label, source: "provider" },
  failureClass: "slow_serving",
  slowServingProviders: [provider],
});

describe("slow serving", () => {
  function replay(rate: (second: number) => number, finalSecond: number) {
    const window = new CumulativeServingRate(0);
    let first: number | undefined;
    for (let t = 1; t <= finalSecond; t++) {
      window.delta("generation", rate(t) * 4);
      if (window.measure(t * 1000)?.slow) first ??= t;
    }
    return first;
  }

  it.each([23, 46, 55])("ends continuous %d tok/s at 300 s", rate => {
    expect(replay(() => rate, 600)).toBe(300);
  });

  it.each([60, 84, 100])("leaves long-running %d tok/s alone", rate => {
    expect(replay(() => rate, 900)).toBeUndefined();
  });

  it("keeps the cumulative first 200 seconds in the 300-second rate", () => {
    expect(replay(t => t <= 200 ? 30 : 150, 300)).toBeUndefined();
    expect(replay(t => t <= 240 ? 20 : 100, 300)).toBe(300);
  });

  it("checks a slow second half at 600 s without rechecking every delta", () => {
    expect(replay(t => t <= 300 ? 84 : 20, 900)).toBe(600);
  });

  it("uses native token counts for complete turns, with bytes only for a pending turn", () => {
    const window = new CumulativeServingRate(0);
    window.delta("finished", 24_000);
    window.finish("finished", 24_000);
    window.delta("inflight", 4);
    expect(window.measure(300_000)).toMatchObject({ slow: false, estimated: true,
      checkpointSeconds: 300, tokensPerSecond: 24_001 / 300 });
  });

  it("retries the advisor on its exact model once and a second slow attempt remains failed", async () => {
    const calls: unknown[] = [];
    const result = await executeLensWithRetry({
      job: { lens: { id: "audit", title: "Audit", focus: "Audit" }, model, role: "validator-review" },
      roster: [fallback],
      validatorReviewFailoverModel: fallback,
      deps: {
        runAttempt: async (job, _, overrides) => {
          calls.push([job.model, overrides?.ignoreServingProviders]);
          return slow(calls.length === 1 ? "cohere" : "deepinfra");
        },
      },
    });
    expect(calls).toEqual([[model, undefined], [model, ["cohere"]]]);
    expect(result.lensResult.conclusion).toBe("failure");
    expect(result.failoverUsed).toBe(false);
    expect(result.attemptMetrics.map((row) => row.failureClass)).toEqual(["slow_serving", "slow_serving"]);
  });

  it("keeps each Eha council model on its own route for slow serving", () => {
    const minimax = { provider: "openrouter", model: "minimax/minimax-m3", label: "M3" };
    const glmFlash = { provider: "openrouter", model: "z-ai/glm-5.3-flash", label: "Design" };
    const validator = { provider: "openrouter", model: "deepseek/deepseek-v4.1-flash", label: "Validator" };
    const roster = [minimax, glmFlash, minimax, minimax];
    for (const assignedModel of [minimax, glmFlash, model, fallback, validator]) {
      const decision = resolveLensRetry({
        conclusion: "failure", failureClass: "slow_serving", attemptsSoFar: 1,
        assignedModel, roster, slowServingProviders: ["cohere"],
      });
      expect(decision).toMatchObject({ retry: true, model: assignedModel, failover: false,
        ignoreServingProviders: ["cohere"] });
    }
    expect(selectFailoverModel({ assigned: minimax, roster })).toBe(glmFlash);
    expect(selectFailoverModel({ assigned: glmFlash, roster })).toBe(minimax);
  });

  it("preserves unrelated preferences and the first attempt's ignore list", () => {
    const original = { ignore: ["digitalocean", "cohere"], sort: "throughput", data_collection: "deny" };
    expect(withIgnoredServingProviders(original, ["cohere", "deepinfra"])).toEqual({
      ...original, ignore: ["digitalocean", "cohere", "deepinfra"],
    });
    expect(original.ignore).toEqual(["digitalocean", "cohere"]);
  });

  it("breaches the council after exhausted slow serving, even within reviewer tolerance", () => {
    const runs = [
      { role: "reviewer", lensId: "risk", conclusion: "failure" as const, slowServingFailed: true },
      { role: "reviewer", lensId: "design", conclusion: "success" as const },
      { role: "validator-review", lensId: "audit", conclusion: "success" as const },
    ];
    expect(evaluateCouncilPolicy({ runs, configuredMaxDegradedLenses: 1 }).status).toBe("breached");
    expect(evaluateCouncilPolicy({
      runs: runs.map((run) => ({ ...run, slowServingFailed: false })),
      configuredMaxDegradedLenses: 1,
    }).status).toBe("degraded");
  });

  it("retains the 65-minute serial admission guard for reviewer and validator roles", () => {
    const policy = { runTimeoutSeconds: 900, validatorRunTimeoutSeconds: 1200 };
    expect(assessSerialBudget({ ...policy, jobTimeoutMinutes: 65 }).message).toContain("3637");
    expect(assessSerialBudget({ ...policy, jobTimeoutMinutes: 65 }).outcome).toBe("pass");
    expect(assessSerialBudget({ ...policy, jobTimeoutMinutes: 60 }).outcome).toBe("fail");
  });

  it("can retry synthesis on its exact model without spending a second full validator allocation", async () => {
    const calls: unknown[] = [];
    const result = await executeSynthesisWithFailover({
      validator: model,
      deps: {
        runAttempt: async (used, _, overrides) => {
          calls.push([used, overrides]);
          return slow();
        },
        retryBudget: () => ({ validatorSeconds: 1200, jobTimeoutMinutes: 65, elapsedSeconds: 2700, jobElapsedSeconds: 2737 }),
      },
    });
    expect(calls).toEqual([[model, undefined], [model, { ignoreServingProviders: ["cohere"], runTimeoutSeconds: 900 }]]);
    expect(result.failoverUsed).toBe(false);
    expect(result.result.conclusion).toBe("failure");
  });

  it("keeps the same synthesis budget when the slow provider is unreported", async () => {
    const calls: unknown[] = [];
    const warnings: string[] = [];
    await executeSynthesisWithFailover({
      validator: model,
      deps: {
        runAttempt: async (used, _, overrides) => {
          calls.push([used, overrides]);
          return { ...slow(), slowServingProviders: undefined };
        },
        retryBudget: () => ({ validatorSeconds: 1200, jobTimeoutMinutes: 65, elapsedSeconds: 2700, jobElapsedSeconds: 2737 }),
        warn: message => warnings.push(message),
      },
    });
    expect(calls).toEqual([[model, undefined], [model, { runTimeoutSeconds: 900 }]]);
    expect(warnings.join("\n")).toContain("slow_serving_unattributed");
  });
});

describe("generation route evidence", () => {
  it("retries once with unchanged routing when all six generation lookups return 404", async () => {
    const requests: URL[] = [];
    const fetchMock = spyOn(globalThis, "fetch").mockImplementation(async request => {
      requests.push(new URL(String(request)));
      return new Response(null, { status: 404 });
    });
    try {
      const calls: unknown[] = [];
      const warnings: string[] = [];
      const result = await executeLensWithRetry({
        job: { lens: { id: "audit", title: "Audit", focus: "Audit" }, model, role: "validator-review" },
        roster: [fallback],
        validatorReviewFailoverModel: fallback,
        deps: {
          warn: message => warnings.push(message),
          runAttempt: async (job, _, overrides) => {
            calls.push([job.model, overrides]);
            if (calls.length === 2) return { ...slow(), slowServingProviders: undefined };
            const generations = new OpenRouterGenerations("fixture-key");
            generations.observe({ provider: "openrouter", responseId: "gen-interrupted" });
            const proof = await generations.settle("gen-interrupted", ["gen-interrupted"], ["digitalocean"]);
            expect(proof.generationRouting?.generations.map(row => row.provider)).toEqual([null]);
            return { ...slow(), slowServingProviders: proof.slowServingProviders };
          },
        },
      });
      expect(requests.map(url => url.pathname + url.search)).toEqual(
        Array(6).fill("/api/v1/generation?id=gen-interrupted"),
      );
      expect(calls).toEqual([[model, undefined], [model, undefined]]);
      expect(result.failoverUsed).toBe(false);
      expect(result.lensResult.conclusion).toBe("failure");
      expect(result.attemptMetrics.map(row => row.failureClass)).toEqual(["slow_serving", "slow_serving"]);
      expect(warnings.join("\n")).toContain("slow_serving_unattributed");
    } finally {
      fetchMock.mockRestore();
    }
  }, 20_000);

  it("retries on the same model using completed slow generations when the interrupted lookup exhausts the drain", async () => {
    const requests: string[] = [];
    const fetchMock = spyOn(globalThis, "fetch").mockImplementation(async (request, init) => {
      const url = new URL(String(request));
      const signal = init?.signal;
      if (url.pathname === "/api/v1/providers") {
        requests.push("directory");
        expect(signal?.aborted).toBe(false);
        return Response.json({ data: [{ name: "Cohere", slug: "cohere" }] });
      }
      const id = url.searchParams.get("id")!;
      requests.push(id);
      if (id === "interrupted") {
        return new Promise<Response>((_, reject) => {
          if (!signal || signal.aborted) {
            reject(signal?.reason);
            return;
          }
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
      }
      return Response.json({ data: {
        provider_name: "Cohere", native_tokens_completion: 46, generation_time: 1000,
      } });
    });
    try {
      const calls: unknown[] = [];
      const result = await executeLensWithRetry({
        job: { lens: { id: "audit", title: "Audit", focus: "Audit" }, model, role: "validator-review" },
        roster: [fallback],
        deps: {
          runAttempt: async (job, _, overrides) => {
            calls.push([job.model, overrides?.ignoreServingProviders]);
            if (calls.length === 2) return { ...slow(), conclusion: "success", failureClass: undefined };
            const generations = new OpenRouterGenerations("fixture-key");
            for (const responseId of ["finished-1", "finished-2"]) {
              generations.observe({ provider: "openrouter", responseId }, true, 46);
            }
            generations.observe({ provider: "openrouter", responseId: "interrupted" });
            const proof = await generations.settle("interrupted", ["finished-1", "finished-2", "interrupted"], []);
            expect(proof.generationRouting?.generations.map((row) => row.provider)).toEqual(["Cohere", "Cohere", null]);
            return { ...slow(), slowServingProviders: proof.slowServingProviders };
          },
        },
      });
      expect(requests.slice(0, 3)).toEqual(["finished-1", "finished-2", "interrupted"]);
      expect(requests.at(-1)).toBe("directory");
      expect(calls).toEqual([[model, undefined], [model, ["cohere"]]]);
      expect(result.lensResult.conclusion).toBe("success");
    } finally {
      fetchMock.mockRestore();
    }
  }, 20_000);

  it("records every ID once with bounded, null-safe provider latency statistics", async () => {
    const { GENERATION_NOT_REPORTED, summarizeGenerationRouting, slowProviderNames, providerIgnoreSlugs } =
      await import("../src/openrouter-generation");
    const item = (responseId: string, provider: string | null, latencyMs: number | null) =>
      ({ responseId, provider, latencyMs, timestamp: "2026-12-05T00:00:00.000Z", outputTokens: 12 });
    const generations = [item("gen-1", "DeepInfra", 10), item("gen-2", "DeepInfra", 20),
      item("gen-3", "Cohere", 30), item("gen-4", null, null)];
    expect(summarizeGenerationRouting(generations)).toEqual({
      generations,
      providers: [
        { provider: "DeepInfra", count: 2, latencyMedianMs: 15, latencyMaxMs: 20 },
        { provider: "Cohere", count: 1, latencyMedianMs: 30, latencyMaxMs: 30 },
        { provider: null, count: 1, latencyMedianMs: null, latencyMaxMs: null },
      ],
    });
    const slow = { ...GENERATION_NOT_REPORTED, servingProvider: "Cohere", generationTimeMs: 1000, nativeTokensCompletion: 20 };
    const fast = { ...slow, servingProvider: "DeepInfra", nativeTokensCompletion: 100 };
    expect(slowProviderNames([undefined, slow, fast])).toEqual(["Cohere"]);
    expect(slowProviderNames([undefined, fast])).toEqual([]);
    expect(slowProviderNames([slow, slow])).toEqual(["Cohere"]);
    const response = (rows: unknown[]) => (async () => Response.json({ data: rows })) as typeof fetch;
    const signal = new AbortController().signal;
    expect(await providerIgnoreSlugs(["Cohere"], signal, response([
      { name: "Cohere", slug: "cohere" }, { name: "DeepInfra", slug: "deepinfra" },
    ]))).toEqual(["cohere"]);
    expect(await providerIgnoreSlugs(["Cohere"], signal, response([
      { name: "Cohere", slug: "cohere" }, { name: "Cohere", slug: "other" },
    ]))).toEqual([]);
  });
});
