/**
 * Parse the GitHub Actions event context into a structured format.
 * Handles pull_request, issues, issue_comment, pull_request_review events.
 */
import * as core from "@actions/core";
import { readFileSync } from "fs";
import type { GitHubEntityContext, ActionInputs } from "../types.js";
import { parseReasoningModes, resolveReasoningControl } from "../openrouter-reasoning.js";
import { parseOpenRouterModelMaxTokens, parseOpenRouterProviderPreferences } from "../openrouter-routing.js";

function parseBooleanInput(value: string, defaultValue: boolean): boolean {
  const normalized = value.trim().toLowerCase();
  if (!normalized) return defaultValue;
  return !["false", "0", "off", "no"].includes(normalized);
}

function parseSeverityInput(value: string): ActionInputs["severityThreshold"] {
  const normalized = value.trim().toLowerCase();
  if (!normalized) return "";
  if (normalized === "critical" || normalized === "important" || normalized === "minor") {
    return normalized;
  }
  core.warning(`Ignoring invalid severity_threshold input: ${normalized}`);
  return "";
}

function parseMaxCostInput(value: string): number | null | undefined {
  const normalized = value.trim();
  if (!normalized) return undefined;
  if (["0", "off", "none", "false", "disabled"].includes(normalized.toLowerCase())) return null;
  const parsed = Number(normalized);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    core.warning(`Ignoring invalid max_cost_usd input: ${normalized}`);
    return undefined;
  }
  return parsed;
}

function parseReviewAgentCountInput(value: string): number | undefined {
  const normalized = value.trim();
  if (!normalized) return undefined;
  const parsed = Number(normalized);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 8) {
    core.warning(`Ignoring invalid review_agent_count input: ${normalized}`);
    return undefined;
  }
  return parsed;
}

function parsePositiveIntegerInput(name: string, value: string, defaultValue: number): number {
  const normalized = value.trim();
  if (!normalized) return defaultValue;
  const parsed = Number(normalized);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    core.warning(`Ignoring invalid ${name} input: ${normalized}`);
    return defaultValue;
  }
  return parsed;
}

/**
 * Parse `stall_timeout_seconds`, FAILING CLOSED on anything unreadable.
 *
 * Deliberately unlike `parsePositiveIntegerInput` above, which warns and falls
 * back to its default. A watchdog is a safety mechanism: silently disabling it
 * (or silently widening it) because someone typed `12O` would leave the review
 * exposed to exactly the hang this input exists to bound, behind a green log
 * line. A misconfigured watchdog is a configuration failure, and it must be
 * reported before any model runs rather than discovered 600 seconds later.
 *
 * An EMPTY value is not a misconfiguration — it is the documented default, and
 * the documented default is 0 (disabled), so a consumer that never sets this
 * input behaves exactly as it did before the input existed.
 *
 * @throws {Error} when the value is present and not a non-negative integer.
 */
function parseNonNegativeSecondsInput(value: string, inputName: string): number {
  const normalized = value.trim();
  if (!normalized) return 0;
  const parsed = Number(normalized);
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw new Error(
      `Invalid ${inputName} input: "${normalized}". ` +
        "Expected a non-negative integer number of seconds (0 disables the watchdog). " +
        "Refusing to run: a watchdog that silently disables itself on a typo is not a watchdog.",
    );
  }
  return parsed;
}

export function parseStallTimeoutSecondsInput(value: string): number {
  const normalized = value.trim();
  if (!normalized) return 0;
  const parsed = Number(normalized);
  if (!Number.isInteger(parsed) || parsed < 0) {
    throw new Error(
      `Invalid stall_timeout_seconds input: "${normalized}". ` +
        "Expected a non-negative integer number of seconds (0 disables the stream-idle watchdog). " +
        "Refusing to run: a watchdog that silently disables itself on a typo is not a watchdog.",
    );
  }
  return parsed;
}

/** Parse `first_turn_timeout_seconds`; the error must name THIS input. */
export function parseFirstTurnTimeoutSecondsInput(value: string): number {
  return parseNonNegativeSecondsInput(value, "first_turn_timeout_seconds");
}

/**
 * Parse `job_timeout_minutes`, FAILING CLOSED on anything unreadable.
 *
 * Modelled on `parseStallTimeoutSecondsInput` above rather than on
 * `parsePositiveIntegerInput`, and for the same reason. This value is only ever
 * read to assert a safety precondition (see `assessSerialBudget`). A parser that
 * warned and fell back would resolve a typo into a DIFFERENT cap than the runner
 * is actually enforcing, and would then cheerfully report that the arithmetic
 * checks out against a number nobody configured.
 *
 * An EMPTY value is not a misconfiguration — it is the documented absence of the
 * input, and it is what every consumer that has not adopted it yet will send.
 * Absence returns `undefined` so the guard can report `unchecked` instead of
 * silently passing.
 *
 * Values above `Number.MAX_SAFE_INTEGER` are REJECTED: the budget guard multiplies
 * the resolved cap, and arithmetic past 2^53 silently loses precision.
 * (EHAC-2841)
 *
 * @throws {Error} when the value is present and not a positive integer within
 *   safe-integer range.
 */
export function parseJobTimeoutMinutesInput(value: string): number | undefined {
  const normalized = value.trim();
  if (!normalized) return undefined;
  // Plain decimal digits ONLY, deliberately stricter than a bare `Number()` check.
  // `Number("1e2")` is 100 and `Number.isInteger` accepts it, so a `Number()`-based
  // guard would silently read `1e2` as a 100-minute cap. Anything that is not the
  // literal integer someone meant to type is a configuration error here.
  const parsed = /^\d+$/.test(normalized) ? Number(normalized) : NaN;
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(
      `Invalid job_timeout_minutes input: "${normalized}". ` +
        "Expected a positive integer number of minutes. " +
        "Refusing to run: this value is used to assert that the serial wall-clock budget fits " +
        "inside the job cap, and asserting it against a misread number is worse than not asserting it.",
    );
  }
  assertWithinSafeIntegerRange(normalized, parsed, "job_timeout_minutes", "minutes");
  return parsed;
}

/**
 * Shared guard for the strict safety parsers: reject a value that digits-parses
 * but exceeds `Number.MAX_SAFE_INTEGER`. `Number("10000000000000000000")` is
 * 10000000000000000000 exactly only up to 2^53; past that, ordinary arithmetic
 * (`parsed * 2`, `parsed * 3`) silently loses precision, so a budget guard that
 * multiplied it would assert a fit the run never had. Throw, never clamp —
 * clamping would turn a typo into a DIFFERENT cap than the one reported.
 * (EHAC-2841)
 */
function assertWithinSafeIntegerRange(
  normalized: string,
  parsed: number,
  inputName: string,
  unit: string,
): void {
  if (parsed <= Number.MAX_SAFE_INTEGER) return;
  throw new Error(
    `Invalid ${inputName} input: "${normalized}". ` +
      `Expected a positive integer number of ${unit} no larger than Number.MAX_SAFE_INTEGER (2^53 - 1). ` +
      "Refusing to run: the serial wall-clock budget guard multiplies this value, and " +
      "arithmetic above 2^53 silently loses precision — the asserted fit would not be the real fit.",
  );
}

/**
 * Parse `validator_run_timeout_seconds`, FAILING CLOSED on anything unreadable.
 *
 * Same doctrine as `parseJobTimeoutMinutesInput` / `parseReasoningMaxTokensInput`
 * above. This value is read to (a) bound the validator roles' wall clock and
 * (b) assert the serial wall-clock budget in `assessSerialBudget` — asserting it
 * against a misread number would report a fit that the job never had.
 *
 * An EMPTY value is the SHIPPED DEFAULT: it means "inherit `run_timeout_seconds`",
 * so a consumer that never sets this input behaves exactly as it did before the
 * input existed (undefined → resolved to `runTimeoutSeconds` in the orchestrator).
 *
 * Values above `Number.MAX_SAFE_INTEGER` are REJECTED, not parsed: the serial
 * budget guard multiplies this value (2x/3x), and arithmetic past 2^53 silently
 * loses precision, so the asserted fit would not be the real fit. (EHAC-2841)
 *
 * @throws {Error} when the value is present and not a positive integer within
 *   safe-integer range.
 */
export function parseValidatorRunTimeoutSecondsInput(value: string): number | undefined {
  const normalized = value.trim();
  if (!normalized) return undefined;
  // Plain decimal digits only, for the same `1e2`-style misread reason as
  // `parseJobTimeoutMinutesInput` above.
  const parsed = /^\d+$/.test(normalized) ? Number(normalized) : NaN;
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(
      `Invalid validator_run_timeout_seconds input: "${normalized}". ` +
        "Expected a positive integer number of seconds. " +
        "Refusing to run: a misread validator budget would either starve the one role with no " +
        "degradation tolerance below it or silently widen the serial wall-clock bound the " +
        "budget guard asserts against.",
    );
  }
  assertWithinSafeIntegerRange(normalized, parsed, "validator_run_timeout_seconds", "seconds");
  return parsed;
}

/**
 * Parse `validator_review_failover_model`, FAILING CLOSED on a list.
 *
 * An EMPTY value is the SHIPPED DEFAULT and means "no invalid_output or max_turns failover":
 * the validator-review lane behaves exactly as it did before the input existed.
 * It is deliberately NOT defaulted to the reviewer roster — that would change the
 * policy outcome for every consumer that never asked for it.
 *
 * ONE model, pinned by the caller. A comma or whitespace means the caller typed a
 * list, and silently taking its first entry (or the whole string as one bogus
 * model id) would run the one blocking role on a model nobody chose. (EHAC-2522)
 *
 * @throws {Error} when the value is present and is not a single model spec.
 */
export function parseValidatorReviewFailoverModelInput(value: string): string | undefined {
  const normalized = value.trim();
  if (!normalized) return undefined;
  if (/[\s,]/.test(normalized)) {
    throw new Error(
      `Invalid validator_review_failover_model input: "${normalized}". ` +
        "Expected ONE model spec (e.g. openai/gpt-5.5), not a list. " +
        "Refusing to run: the validator-review failover is a single pinned model.",
    );
  }
  return normalized;
}

/**
 * Parse `validator_failover_model`, FAILING CLOSED on a list (EHAC-3622).
 *
 * Same doctrine as `parseValidatorReviewFailoverModelInput`: empty is the shipped default
 * (the final synthesis stays a single attempt), and a comma or whitespace means a list,
 * which would run the last model of the review on a model nobody chose. Whether the
 * model is distinct from the validator is checked once the validator is known
 * (`resolveValidatorFailoverModel`), because `.elek.yml` can still supply it.
 *
 * @throws {Error} when the value is present and is not a single model spec.
 */
export function parseValidatorFailoverModelInput(value: string): string | undefined {
  const normalized = value.trim();
  if (!normalized) return undefined;
  if (/[\s,]/.test(normalized)) {
    throw new Error(
      `Invalid validator_failover_model input: "${normalized}". ` +
        "Expected ONE model spec (e.g. openrouter/deepseek/deepseek-v4-pro-0813), not a list. " +
        "Refusing to run: the final-validator failover is a single pinned model.",
    );
  }
  return normalized;
}

/**
 * Parse `reasoning_max_tokens`, FAILING CLOSED on anything unreadable.
 *
 * Same doctrine as the two safety parsers above. An EMPTY value is not a
 * misconfiguration — it is the SHIPPED DEFAULT. Nothing is sent, no extension is
 * loaded, and the run is byte-for-byte what it was before this input existed.
 *
 * @throws {Error} when the value is present and not a positive integer.
 */
export function parseReasoningMaxTokensInput(value: string): number | undefined {
  const normalized = value.trim();
  if (!normalized) return undefined;
  // Plain decimal digits only. `Number("1e5")` is 100000 and passes Number.isInteger,
  // so a bare Number() guard would read `1e5` as a cap nobody typed.
  const parsed = /^\d+$/.test(normalized) ? Number(normalized) : NaN;
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(
      `Invalid reasoning_max_tokens input: "${normalized}". ` +
        "Expected a positive integer number of tokens. " +
        "Refusing to run: a misread value would silently shape the reasoning depth of every " +
        "review, and a cap is only worth setting against a number you meant to type.",
    );
  }
  return parsed;
}

/**
 * Parse `max_degraded_lenses`, resolving anything unreadable to 0 (strict).
 *
 * Warn-and-clamp rather than throw, unlike `stall_timeout_seconds`: a
 * misconfigured tolerance that resolves to 0 is exactly the pre-existing
 * behaviour, so it is safe to continue. What must never happen is the opposite —
 * a typo widening what the review accepts. Fail closed, always in the strict
 * direction.
 */
export function parseMaxDegradedLensesInput(value: string): number {
  const normalized = value.trim();
  if (!normalized) return 0;
  const parsed = Number(normalized);
  if (!Number.isInteger(parsed) || parsed < 0) {
    core.warning(
      `Ignoring invalid max_degraded_lenses input: ${normalized}. Using 0 (strict) — ` +
        "a misconfigured tolerance must never widen what the review accepts.",
    );
    return 0;
  }
  return parsed;
}

export function parseInputs(): ActionInputs {
  const openRouterModelMaxTokens = parseOpenRouterModelMaxTokens(core.getInput("openrouter_model_max_tokens"));
  const openRouterReasoningModes = parseReasoningModes(core.getInput("openrouter_model_reasoning_modes"));
  const reasoningMaxTokens = parseReasoningMaxTokensInput(core.getInput("reasoning_max_tokens"));
  for (const [model, outputLimit] of Object.entries(openRouterModelMaxTokens)) {
    const reasoningBudget = resolveReasoningControl(openRouterReasoningModes, model).maxTokens ?? reasoningMaxTokens;
    if (reasoningBudget !== undefined && reasoningBudget >= outputLimit) {
      throw new Error(`OpenRouter model ${model}: reasoning max_tokens (${reasoningBudget}) must be below openrouter_model_max_tokens (${outputLimit}).`);
    }
  }

  return {
    triggerPhrase: core.getInput("trigger_phrase") || "@pi",
    provider: core.getInput("provider") || "anthropic",
    model: core.getInput("model") || "",
    thinking: core.getInput("thinking") || "medium",
    prompt: core.getInput("prompt") || "",
    systemPrompt: core.getInput("system_prompt") || "",
    maxTurns: parseInt(core.getInput("max_turns") || "20", 10),
    runTimeoutSeconds: parsePositiveIntegerInput("run_timeout_seconds", core.getInput("run_timeout_seconds"), 600),
    validatorRunTimeoutSeconds: parseValidatorRunTimeoutSecondsInput(
      core.getInput("validator_run_timeout_seconds"),
    ),
    jobTimeoutMinutes: parseJobTimeoutMinutesInput(core.getInput("job_timeout_minutes")),
    openRouterProviderPreferences: parseOpenRouterProviderPreferences(
      core.getInput("openrouter_provider_preferences"),
    ),
    openRouterModelMaxTokens,
    openRouterReasoningModes,
    reasoningMaxTokens,
    stallTimeoutSeconds: parseStallTimeoutSecondsInput(core.getInput("stall_timeout_seconds")),
    firstTurnTimeoutSeconds: parseFirstTurnTimeoutSecondsInput(core.getInput("first_turn_timeout_seconds")),
    tools: core.getInput("tools") || "",
    configPath: core.getInput("config_path") || ".elek.yml",
    baseBranch: core.getInput("base_branch") || undefined,
    branchPrefix: core.getInput("branch_prefix") || "elek/",
    actorFilter: core.getInput("actor_filter") || "",
    allowedBots: core.getInput("allowed_bots") || "",
    stickyComment: parseBooleanInput(core.getInput("sticky_comment"), true),
    mode: core.getInput("mode") || "review",
    reviewStrategy: core.getInput("review_strategy") || "",
    reviewModels: core.getInput("review_models") || "",
    reviewLenses: core.getInput("review_lenses") || "",
    maxDegradedLenses: parseMaxDegradedLensesInput(core.getInput("max_degraded_lenses")),
    reviewAgentCount: parseReviewAgentCountInput(core.getInput("review_agent_count")),
    advisorModel: core.getInput("advisor_model") || "",
    advisorThinking: core.getInput("advisor_thinking") || "",
    validatorModel: core.getInput("validator_model") || "",
    validatorThinking: core.getInput("validator_thinking") || "",
    validatorReviewFailoverModel: parseValidatorReviewFailoverModelInput(
      core.getInput("validator_review_failover_model"),
    ),
    validatorFailoverModel: parseValidatorFailoverModelInput(core.getInput("validator_failover_model")),
    severityThreshold: parseSeverityInput(core.getInput("severity_threshold")),
    showCost: parseBooleanInput(core.getInput("show_cost"), true),
    costRates: core.getInput("cost_rates") || "",
    maxCostUsd: parseMaxCostInput(core.getInput("max_cost_usd")),
  };
}

/**
 * Parse the GitHub event payload into a structured entity context.
 * Returns null for unsupported event types.
 */
export function parseEntityContext(): GitHubEntityContext | null {
  const eventName = process.env.GITHUB_EVENT_NAME;
  if (!eventName) throw new Error("GITHUB_EVENT_NAME not set");

  const eventPath = process.env.GITHUB_EVENT_PATH;
  if (!eventPath) throw new Error("GITHUB_EVENT_PATH not set");

  const payload = JSON.parse(readFileSync(eventPath, "utf-8"));

  const actor = process.env.GITHUB_ACTOR || payload.sender?.login || "unknown";

  const repo = {
    owner: process.env.GITHUB_REPOSITORY_OWNER || payload.repository?.owner?.login || "",
    repo: (process.env.GITHUB_REPOSITORY || "").split("/")[1] || payload.repository?.name || "",
    fullName: process.env.GITHUB_REPOSITORY || payload.repository?.full_name || "",
    defaultBranch: payload.repository?.default_branch || "main",
  };

  const base: Pick<GitHubEntityContext, "actor" | "repo" | "triggerText" | "isPR" | "entityNumber"> = {
    actor,
    repo,
    triggerText: "",
    isPR: false,
    entityNumber: 0,
  };

  switch (eventName) {
    case "pull_request":
    case "pull_request_target": {
      const pr = payload.pull_request;
      if (!pr) return null;
      return {
        ...base,
        eventName: "pull_request",
        eventAction: payload.action || "opened",
        actorAssociation: pr.author_association,
        entityNumber: pr.number,
        isPR: true,
        triggerText: pr.body || "",
        pr: {
          title: pr.title || "",
          body: pr.body || "",
          headRef: pr.head?.ref || "",
          baseRef: pr.base?.ref || "",
          headSha: pr.head?.sha || "",
          baseSha: pr.base?.sha || "",
        },
      };
    }

    case "issues": {
      const issue = payload.issue;
      if (!issue || issue.pull_request) return null; // skip PRs that show up as issues
      return {
        ...base,
        eventName: "issues",
        eventAction: payload.action || "opened",
        actorAssociation: issue.author_association,
        entityNumber: issue.number,
        isPR: false,
        triggerText: issue.body || "",
        issue: {
          title: issue.title || "",
          body: issue.body || "",
          labels: (issue.labels || []).map((l: any) => (typeof l === "string" ? l : l.name)),
          assignees: (issue.assignees || []).map((a: any) => a.login),
        },
      };
    }

    case "issue_comment": {
      const comment = payload.comment;
      const issue = payload.issue;
      if (!comment || !issue) return null;
      const isPR = !!issue.pull_request;
      return {
        ...base,
        eventName: "issue_comment",
        eventAction: payload.action || "created",
        actorAssociation: comment.author_association,
        entityNumber: issue.number,
        isPR,
        triggerText: comment.body || "",
        ...(isPR
          ? { pr: { title: issue.title || "", body: issue.body || "", headRef: "", baseRef: "", headSha: "", baseSha: "" } }
          : { issue: { title: issue.title || "", body: issue.body || "", labels: [], assignees: [] } }),
      };
    }

    case "pull_request_review": {
      const review = payload.review;
      const pr = payload.pull_request;
      if (!review || !pr) return null;
      return {
        ...base,
        eventName: "pull_request_review",
        eventAction: payload.action || "submitted",
        actorAssociation: review.author_association,
        entityNumber: pr.number,
        isPR: true,
        triggerText: review.body || "",
        pr: {
          title: pr.title || "",
          body: pr.body || "",
          headRef: pr.head?.ref || "",
          baseRef: pr.base?.ref || "",
          headSha: pr.head?.sha || "",
          baseSha: pr.base?.sha || "",
        },
      };
    }

    case "pull_request_review_comment": {
      const reviewComment = payload.comment;
      const pr = payload.pull_request;
      if (!reviewComment || !pr) return null;
      return {
        ...base,
        eventName: "pull_request_review_comment",
        eventAction: payload.action || "created",
        actorAssociation: reviewComment.author_association,
        entityNumber: pr.number,
        isPR: true,
        triggerText: reviewComment.body || "",
        pr: {
          title: pr.title || "",
          body: pr.body || "",
          headRef: pr.head?.ref || "",
          baseRef: pr.base?.ref || "",
          headSha: pr.head?.sha || "",
          baseSha: pr.base?.sha || "",
        },
      };
    }

    default:
      return null;
  }
}
