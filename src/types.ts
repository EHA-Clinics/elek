/** Shared types for pi-actions-bot */
import type { ReasoningModes, ReasoningTelemetry } from "./openrouter-reasoning.js";

export interface ActionInputs {
  // Trigger
  triggerPhrase: string;
  // Model
  provider: string;
  model: string;
  thinking: string;
  // Behavior
  prompt: string;
  systemPrompt: string;
  maxTurns: number;
  /** Wall-clock timeout for one pi invocation, in seconds. */
  runTimeoutSeconds: number;
  /**
   * Wall-clock timeout for the VALIDATOR roles (the `validator-review` lens and
   * the final synthesis), in seconds. Undefined — the shipped default — means
   * "inherit `runTimeoutSeconds`", which is exactly the behaviour before this
   * input existed. A caller that opts in is raising the budget for the one role
   * that has no degradation tolerance below it: the validator is the single
   * serial phase whose failure discards every healthy lens report (EHAC-2833).
   */
  validatorRunTimeoutSeconds?: number;
  /**
   * The caller's own `timeout-minutes` for the review job, mirrored into the
   * action so the serial wall-clock budget can be asserted BEFORE any model runs
   * (see `src/review/serial-budget.ts`).
   *
   * Optional and undefaulted on purpose. A caller that does not pass it gets an
   * `unchecked` report and a `::warning::` rather than a silent pass — a guard
   * that reports success without having checked anything is a gate that cannot
   * fail.
   */
  jobTimeoutMinutes?: number;
  /**
   * OpenRouter provider-routing preferences, already parsed and allowlist-checked.
   * Undefined means "send nothing" — no `provider` field is added to the request,
   * which is exactly the behaviour before this input existed.
   */
  openRouterProviderPreferences?: Record<string, unknown>;
  /** Explicit OpenRouter capability policy; absent entries preserve Pi effort control. */
  openRouterReasoningModes?: ReasoningModes;
  /** Optional OpenRouter budget; replaces effort/enabled. Provider support determines enforcement. */
  reasoningMaxTokens?: number;
  /**
   * Stream-idle watchdog, in seconds. 0 disables it.
   *
   * The wall-clock timer above cannot tell a silent process from a slow one:
   * both consume the whole budget and both report `timeout`. This second,
   * INDEPENDENT timer measures the gap between consecutive pi stream events, so
   * a hung provider request is terminated near the idle threshold and reported
   * as `stall` — a distinct failure class the retry policy can act on.
   */
  stallTimeoutSeconds: number;
  /**
   * First-turn runaway watchdog, in seconds. 0 disables it.
   *
   * The idle watchdog above cannot see this failure shape: glm's failing
   * councils emitted 1k-15k stream events over one turn with NO tool call, so
   * activity never stopped and the idle timer never fired. This timer bounds the
   * first turn — if no `tool_execution_start` arrives within the cap the run is
   * runaway generation, not a slow review, and it is terminated as `runaway` so
   * the retry policy can move it to a distinct model.
   */
  firstTurnTimeoutSeconds: number;
  tools: string;
  /** Repo-local config file path, e.g. .elek.yml. */
  configPath: string;
  baseBranch?: string;
  branchPrefix: string;
  actorFilter: string;
  allowedBots: string;
  stickyComment: boolean;
  /** Mode: review (default), review+edit, or agent (legacy). */
  mode: string;
  /**
   * Review orchestration strategy:
   * - solo: one reviewer, current behavior
   * - crosscheck: two independent read-only lenses, then synthesis
   * - council: four independent read-only lenses, then synthesis
   * - thermos: N independent Thermos-style audit lenses, then synthesis
   */
  reviewStrategy: string;
  /** Optional comma-separated model specs for reviewer lenses. */
  reviewModels: string;
  /** Optional comma-separated built-in lens IDs for multi-agent reviews. */
  reviewLenses?: string;
  /**
   * How many reviewer lenses may fail while the review still completes.
   *
   * Default 0 (strict), so an existing consumer is byte-identical to before. A
   * council is a redundancy mechanism, and scoring it by unanimity-of-availability
   * throws that redundancy away — one hung request blocks the pull request. This
   * knob is the redundancy, and it fails CLOSED: anything unreadable resolves to
   * 0, never to a wider value.
   *
   * Validator roles never consume it. Their failure means nothing audited or
   * reconciled the findings, which is not a degraded review but an absent one.
   */
  maxDegradedLenses: number;
  /** Optional number of parallel reviewer agents for thermos strategy. */
  reviewAgentCount?: number;
  /** Optional model spec for the independent advisor audit. */
  advisorModel?: string;
  /** Optional thinking level for the independent advisor audit. */
  advisorThinking?: string;
  /** Optional model spec for the final orchestrator/validator. */
  validatorModel: string;
  /** Optional thinking level for the final orchestrator/validator. */
  validatorThinking: string;
  /**
   * Optional single model the `validator-review` lane fails over to, ONCE, when
   * its first attempt ends `invalid_output` (EHAC-2522) or `max_turns` (EHAC-3644).
   * Undefined — the shipped default — keeps those classes a blocking no-retry, exactly
   * as before.
   */
  validatorReviewFailoverModel?: string;
  /**
   * Optional single model the FINAL validator (the synthesis) fails over to, ONCE, when
   * its first attempt ends `stall`, `invalid_output` or `max_turns` (EHAC-3644), within
   * the live job clock (EHAC-3622). Undefined, the shipped default, keeps the synthesis a single attempt.
   */
  validatorFailoverModel?: string;
  /** Optional prompt-level severity threshold for reported findings. */
  severityThreshold: "" | "critical" | "important" | "minor";
  /** Show estimated review cost in logs, outputs, and comments. */
  showCost: boolean;
  /**
   * Optional pricing overrides:
   * model=inputPerMillion:outputPerMillion,...
   */
  costRates: string;
  /**
   * Optional soft cap for the estimated review cost. When a multi-lens
   * strategy would exceed this cap before execution, elek downgrades to a
   * cheaper strategy.
  */
  maxCostUsd?: number | null;
}

/**
 * Where the PR diff elek reviewed came from, recorded at the moment it was read (U4).
 *
 * - `"remote"`: `git diff <base>...<head>` with the head taken from `origin/<head ref>`, verified
 *   equal to the PR head SHA elek resolved.
 * - `"head"`: the same, with the head taken from the checked-out `HEAD`: preferred when `HEAD` IS
 *   the PR head; otherwise used only when no exact `origin/<head ref>` exists and `HEAD` contains the
 *   PR head (a merge checkout, e.g. a fork PR), in which case `reviewedHeadSha` is the merge
 *   commit's own SHA, because that is the tree that was diffed.
 * - `"api"`: GitHub's live PR diff (`pulls.get`, diff media type). It is bound to NO commit, so
 *   `reviewedHeadSha` and `reviewedBaseSha` are always absent for it.
 *
 * The SHAs are the exact commits passed to the three-dot `git diff <base>...<head>`, resolved
 * immediately before it ran; git diffs from their merge-base, so `reviewedBaseSha` is the base TIP
 * that was passed, not the merge-base (`git merge-base` of the two SHAs reproduces it). They
 * are never copied from the event payload or `pulls.get`, so a branch that moves during the job
 * cannot make the record name a tree that was not diffed.
 */
export type ReviewedDiffSource = "remote" | "head" | "api";

export interface ReviewedDiffProvenance {
  diffSource: ReviewedDiffSource;
  /** 40- or 64-hex commit elek diffed as the head. Absent when `diffSource` is `"api"`. */
  reviewedHeadSha?: string;
  /** 40- or 64-hex base tip passed to the three-dot diff. Absent when `diffSource` is `"api"`. */
  reviewedBaseSha?: string;
}

export interface GitHubEntityContext {
  eventName: "pull_request" | "issues" | "issue_comment" | "pull_request_review" | "pull_request_review_comment";
  eventAction: string;
  actor: string;
  actorAssociation?: string;
  repo: { owner: string; repo: string; fullName: string; defaultBranch: string };
  entityNumber: number;
  isPR: boolean;
  /** The body/comment text that triggered the action */
  triggerText: string;
  /** PR-specific fields */
  pr?: {
    title: string;
    body: string;
    headRef: string;
    baseRef: string;
    headSha: string;
    baseSha: string;
  };
  /** Issue-specific fields */
  issue?: {
    title: string;
    body: string;
    labels: string[];
    assignees: string[];
  };
}

/**
 * Why a pi run ended badly.
 *
 * This is the TOTAL set of terminal classes the retry policy is allowed to
 * branch on. It replaces the previous implicit `"stall" | "timeout"` reading of
 * a sanitized error string: retry behaviour must never be inferred by matching
 * prose, because the prose is provider-controlled and changes without notice.
 *
 * - `stall`              the stream-idle watchdog fired: no valid pi stream
 *                        activity for `stallTimeoutSeconds`.
 * - `timeout`            the wall-clock budget expired while work was ongoing.
 * - `max_turns`          pi started more turns than `maxTurns` allows.
 * - `invalid_output`     pi exited cleanly but produced nothing usable.
 * - `provider_transient` a structured provider status that is worth one retry
 *                        on the SAME model (429, 5xx, and similar).
 * - `provider_unavailable` HTTP 404: the MODEL is not reachable for this account — the
 *   workspace guardrail denies it, or no endpoint satisfies the routing policy. A fact about
 *   one model, not about the request, so a DIFFERENT model is the remedy by definition
 * - `provider_permanent` a structured provider status that a retry cannot fix
 *                        (authentication, authorization, configuration).
 * - `process_error`      the child process itself failed (spawn error, or a
 *                        non-zero exit with no other established cause).
 * - `unknown`            elek could not establish a class. Never retried.
 */
export type PiFailureClass =
  | "stall"
  | "runaway"
  | "timeout"
  | "slow_serving"
  | "tool_access"
  | "max_turns"
  | "invalid_output"
  | "provider_transient"
  | "provider_unavailable"
  | "provider_permanent"
  | "process_error"
  | "unknown";

/** The subset of PiFailureClass that elek itself causes by killing the child. */
export type PiTerminationReason = "stall" | "runaway" | "timeout" | "max_turns" | "slow_serving";

/**
 * Stream telemetry for one physical pi attempt.
 *
 * Every field is additive and optional so an older consumer of the review
 * summary keeps working. `stall_timeout_seconds` is calibrated FROM these
 * numbers — specifically from `maxIdleSecondsObserved` across SUCCESSFUL runs —
 * so they have to be emitted before the threshold can be justified.
 */
export interface PiStreamTelemetry {
  /** Seconds from spawn to the first valid stream event; null if none arrived. */
  timeToFirstEventSeconds?: number | null;
  /** Largest observed gap between consecutive stream events, in seconds. */
  maxIdleSecondsObserved?: number;
  /** Count of successfully parsed pi stream events (raw stdout chunks in text mode). */
  streamEventCount?: number;
  /** Count of stdout lines that did not parse as JSON. Diagnostics only — these never reset the idle timer. */
  malformedLineCount?: number;
  /** `type` of the last successfully parsed stream event. */
  lastEventType?: string;
  /** Count of tool calls the model started (tool_execution_start events). */
  toolCalls?: number;
  /** Count of those tool calls that ended with isError. */
  toolErrors?: number;
  /** Count of tool calls that ended WITHOUT isError (unclosed calls count for none). */
  toolSuccesses?: number;
  /** Prompt-side usage over EVERY assistant turn; absent when no turn reported usage. */
  promptUsage?: PromptUsageTelemetry;
}

/**
 * What the model was actually sent, summed across turns.
 *
 * `usage.inputTokens` on a run is the FINAL turn's `input`, and pi-ai reports that
 * net of cache (`prompt_tokens - cached_tokens - cache_write_tokens`), so a lens
 * handed a ~198k-char prompt can show 696 there (eha_care #5129, run 40613682758).
 * That figure prices the last call; it says nothing about what the lens saw. These
 * fields do: a prompt token is `input + cacheRead + cacheWrite` for one call.
 */
export interface PromptUsageTelemetry {
  /** Assistant messages that reported usage (one per model call). */
  assistantMessages: number;
  /** Prompt tokens of the first call: the packed prompt before any tool output. */
  firstTurnPromptTokens: number;
  /** Prompt tokens summed over every call, cache included. */
  promptTokensTotal: number;
  inputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
}

export interface PiRunResult extends PiStreamTelemetry {
  generationRouting?: import("./openrouter-generation.js").GenerationRouting;
  servingCheckpoints?: import("./slow-serving.js").ServingCheckpoint[];
  /** OpenRouter slugs proven to have served the slow window. */
  slowServingProviders?: string[];
  /** Request controls observed by the configured Pi extension, never raw reasoning. */
  reasoning?: ReasoningTelemetry;
  conclusion: "success" | "failure";
  output: string;
  sessionId?: string;
  turnsUsed: number;
  providerRetries: number;
  durationSeconds: number;
  costUsd: number;
  usage: {
    inputTokens: number;
    outputTokens: number;
    estimated: boolean;
    modelLabel: string;
    source: "builtin" | "override" | "provider" | "unknown";
  };
  /**
   * What actually served this run on OpenRouter (EHAC-2280, AC #1).
   *
   * All four are additive and optional, and all four are ABSENT — not null — on any
   * run that did not go through OpenRouter, so a non-OpenRouter review's record is
   * shaped exactly as it was before this existed. When the lookup ran but could not
   * report, they are `null`, which means "not reported": never a pass, never a
   * failure. See `src/openrouter-generation.ts` for the proven chain and why the
   * lookup can never fail a review.
   */
  servingProvider?: string | null;
  /** Always null — not a field of OpenRouter's generation endpoint. See that module. */
  quantization?: null;
  /** Reasoning tokens the provider billed. The measurement pi's own Usage lacks. */
  nativeTokensReasoning?: number | null;
  generationTimeMs?: number | null;
  latencyMs?: number | null;
  /**
   * pi's `AssistantMessage.responseId` for the decisive attempt — for OpenRouter, the
   * generation id the capture above is keyed on. Kept on the result because that is
   * where the lookup reads it from; deliberately NOT copied into the coverage record,
   * which needs the endpoint name, not a provider-side correlation id.
   */
  responseId?: string;
  /** Set whenever `conclusion` is "failure". Absent on success. */
  failureClass?: PiFailureClass;
  /** Structured provider HTTP status recovered without parsing arbitrary prose. */
  providerHttpStatus?: number;
  /** Bounded provider routing-policy reasons, when the structured envelope reports them. */
  providerIneligibilityReasons?: string[];
  /** Set ONLY when elek terminated the child itself. Absent when pi exited on its own. */
  terminationReason?: PiTerminationReason;
}

export interface PrepareResult {
  commentId?: number;
  branchName?: string;
  baseBranch: string;
  promptText: string;
}
