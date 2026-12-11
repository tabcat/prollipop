import { BaseBlockstore } from "blockstore-core/base";
import type { Blockstore, Pair } from "interface-blockstore";
import type { CID } from "multiformats/cid";

type AbortOptions = Parameters<Blockstore["get"]>[1];

/**
 * Reads from `top`, then `base`; writes only to `top`. A fresh `top` over a
 * shared `base` gives each benchmark iteration the same starting store
 * without copying `base`.
 */
export class OverlayBlockstore extends BaseBlockstore {
  constructor(
    readonly base: Blockstore,
    readonly top: Blockstore,
  ) {
    super();
  }

  override async has(key: CID, options?: AbortOptions): Promise<boolean> {
    return (await this.top.has(key, options)) || this.base.has(key, options);
  }

  override put(
    key: CID,
    val: Uint8Array | Iterable<Uint8Array> | AsyncIterable<Uint8Array>,
    options?: AbortOptions,
  ) {
    return this.top.put(key, val, options);
  }

  override async *get(
    key: CID,
    options?: AbortOptions,
  ): AsyncGenerator<Uint8Array> {
    const store = (await this.top.has(key, options)) ? this.top : this.base;
    yield* store.get(key, options);
  }

  override async delete(key: CID, options?: AbortOptions): Promise<void> {
    await this.top.delete(key, options);
  }

  override getAll(
    options?: AbortOptions,
  ): Generator<Pair> | AsyncGenerator<Pair> {
    return this.top.getAll(options);
  }
}

// tinybench does not await teardown, so a pool's disposal can still be
// running when the next bench starts; every setup waits for it first
let disposing: Promise<void> = Promise.resolve();

/**
 * Per-iteration state for a vitest bench whose operation consumes its
 * input. tinybench has no per-iteration hook here, so the bench runs a fixed
 * number of iterations and `setup` (untimed, before warmup and before the
 * run) prepares one state per iteration, plus one for tinybench's first
 * probing call.
 */
export const pooled = <T>(
  make: () => Promise<T> | T,
  options: {
    iterations: number;
    warmupIterations?: number;
    dispose?: (item: T) => Promise<void> | void;
  },
) => {
  const warmupIterations = options.warmupIterations ?? 1;
  let items: T[] = [];
  const made: T[] = [];
  return {
    take: (): T => {
      const item = items.pop();
      if (item === undefined) throw new Error("bench pool is empty.");
      return item;
    },
    benchOptions: {
      time: 0,
      iterations: options.iterations,
      warmupTime: 0,
      warmupIterations,
      setup: async (_task: unknown, mode?: "run" | "warmup") => {
        await disposing;
        const count =
          (mode === "warmup" ? warmupIterations : options.iterations) + 1;
        items = [];
        for (let i = 0; i < count; i++) {
          const item = await make();
          made.push(item);
          items.push(item);
        }
      },
      teardown: (): Promise<void> => {
        const items = made.splice(0);
        disposing = disposing.then(async () => {
          for (const item of items) {
            try {
              await options.dispose?.(item);
            } catch (e) {
              console.error("bench pool dispose failed", e);
            }
          }
        });
        return disposing;
      },
    },
  };
};
