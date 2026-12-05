// Pi's completed messages carry provider-reported output usage. A running
// generation has only streamed UTF-8 bytes. Use four bytes per estimated
// token for those generations and report when a checkpoint uses the estimate.
export const SLOW_SERVING_BYTES_PER_TOKEN = 4;
export const SLOW_SERVING_FLOOR_TOKENS_PER_SECOND = 60;
export const SLOW_SERVING_CHECKPOINTS_SECONDS = [300, 600] as const;

type Checkpoint = (typeof SLOW_SERVING_CHECKPOINTS_SECONDS)[number];

export interface ServingCheckpoint {
  checkpointSeconds: Checkpoint;
  elapsedSeconds: number;
  tokensPerSecond: number;
  estimated: boolean;
  slow: boolean;
}

interface GenerationTotal {
  bytes: number;
  outputTokens?: number;
}

export class CumulativeServingRate {
  private readonly generations = new Map<string, GenerationTotal>();
  private nextCheckpoint = 0;

  constructor(private readonly startedAt: number) {}

  private generation(id: string) {
    const known = this.generations.get(id);
    if (known) return known;
    const entry: GenerationTotal = { bytes: 0 };
    this.generations.set(id, entry);
    return entry;
  }

  delta(id: string, bytes: number): void {
    this.generation(id).bytes += bytes;
  }

  finish(id: string, outputTokens: number | undefined): void {
    if (outputTokens !== undefined) this.generation(id).outputTokens ??= outputTokens;
  }

  measure(at: number): (ServingCheckpoint & { generationIds: string[] }) | undefined {
    const checkpointSeconds = SLOW_SERVING_CHECKPOINTS_SECONDS[this.nextCheckpoint];
    const elapsedSeconds = (at - this.startedAt) / 1000;
    if (checkpointSeconds === undefined || elapsedSeconds < checkpointSeconds) return undefined;
    this.nextCheckpoint += 1;

    let tokens = 0;
    let estimated = false;
    for (const generation of this.generations.values()) {
      estimated ||= generation.outputTokens === undefined;
      tokens += generation.outputTokens ?? generation.bytes / SLOW_SERVING_BYTES_PER_TOKEN;
    }
    const tokensPerSecond = tokens / elapsedSeconds;
    return {
      checkpointSeconds,
      elapsedSeconds,
      tokensPerSecond,
      estimated,
      slow: this.generations.size > 0 && tokensPerSecond < SLOW_SERVING_FLOOR_TOKENS_PER_SECOND,
      generationIds: [...this.generations.keys()],
    };
  }
}

/** Apply only to the replacement attempt and preserve its other routing preferences. */
export function withIgnoredServingProviders(
  preferences: Record<string, unknown> | undefined,
  providers: readonly string[],
): Record<string, unknown> {
  const previous = Array.isArray(preferences?.ignore) ? preferences.ignore : [];
  return { ...preferences, ignore: [...new Set([...previous, ...providers])] };
}
