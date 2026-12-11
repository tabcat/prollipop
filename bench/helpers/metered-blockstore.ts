import { BaseBlockstore } from "blockstore-core/base";
import type { Blockstore, Pair } from "interface-blockstore";
import type { CID } from "multiformats/cid";

export interface MeteredOptions {
  /**
   * Milliseconds each get waits before it reads, as a stand-in for a round
   * trip to a peer.
   */
  delay?: number;
  /**
   * The most gets in flight at once; further gets queue.
   */
  maxInFlight?: number;
}

type AbortOptions = Parameters<Blockstore["get"]>[1];

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Wraps a blockstore, counts gets and puts and their bytes, and can delay
 * gets and cap how many run at once (a simulated peer).
 */
export class MeteredBlockstore extends BaseBlockstore {
  gets = 0;
  puts = 0;
  getBytes = 0;
  putBytes = 0;
  peakInFlight = 0;

  readonly delay: number;
  readonly maxInFlight: number;
  #inFlight = 0;
  readonly #waiting: (() => void)[] = [];

  constructor(
    readonly inner: Blockstore,
    options: MeteredOptions = {},
  ) {
    super();
    this.delay = options.delay ?? 0;
    this.maxInFlight = options.maxInFlight ?? Infinity;
  }

  reset(): void {
    this.gets = 0;
    this.puts = 0;
    this.getBytes = 0;
    this.putBytes = 0;
    this.peakInFlight = 0;
  }

  async #acquire(): Promise<void> {
    while (this.#inFlight >= this.maxInFlight) {
      await new Promise<void>((resolve) => this.#waiting.push(resolve));
    }
    this.#inFlight++;
    this.peakInFlight = Math.max(this.peakInFlight, this.#inFlight);
  }

  #release(): void {
    this.#inFlight--;
    this.#waiting.shift()?.();
  }

  override has(key: CID, options?: AbortOptions) {
    return this.inner.has(key, options);
  }

  override async put(
    key: CID,
    val: Uint8Array | Iterable<Uint8Array> | AsyncIterable<Uint8Array>,
    options?: AbortOptions,
  ): Promise<CID> {
    if (!(val instanceof Uint8Array)) {
      throw new TypeError("MeteredBlockstore.put takes a Uint8Array.");
    }
    this.puts++;
    this.putBytes += val.length;
    return this.inner.put(key, val, options);
  }

  override async *get(
    key: CID,
    options?: AbortOptions,
  ): AsyncGenerator<Uint8Array> {
    await this.#acquire();
    const chunks: Uint8Array[] = [];
    try {
      this.gets++;
      if (this.delay > 0) await sleep(this.delay);
      for await (const chunk of this.inner.get(key, options)) {
        chunks.push(chunk);
        this.getBytes += chunk.length;
      }
    } finally {
      this.#release();
    }
    yield* chunks;
  }

  override delete(key: CID, options?: AbortOptions) {
    return this.inner.delete(key, options);
  }

  override getAll(
    options?: AbortOptions,
  ): Generator<Pair> | AsyncGenerator<Pair> {
    return this.inner.getAll(options);
  }
}
