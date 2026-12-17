import { BUCKET_VERSION } from "./constants.js";
import {
  Bucket,
  BucketBlock,
  BucketContext,
  DecodedBucket,
  Entry,
  ProllyTree,
} from "./interface.js";

export class DefaultEntry implements Entry {
  constructor(
    readonly key: Entry["key"],
    readonly val: Entry["val"],
  ) {}
}

export class DefaultDecodedBucket implements DecodedBucket {
  #addressed: BucketBlock;
  readonly v = BUCKET_VERSION;

  constructor(
    readonly average: number,
    readonly level: number,
    readonly entries: Entry[],
    addressed: BucketBlock,
    readonly mh: number,
    readonly isClosed: boolean,
  ) {
    this.#addressed = addressed;
  }

  getBlock(): BucketBlock {
    return this.#addressed;
  }
}

export class DefaultBucket implements Bucket {
  #addressed: BucketBlock;
  #context: BucketContext;
  readonly v = BUCKET_VERSION;

  constructor(
    readonly average: number,
    readonly level: number,
    readonly entries: Entry[],
    addressed: BucketBlock,
    context: BucketContext,
    readonly mh: number,
    readonly isClosed: boolean,
  ) {
    this.#addressed = addressed;
    this.#context = context;
  }

  getBlock(): BucketBlock {
    return this.#addressed;
  }

  getContext(): BucketContext {
    return this.#context;
  }
}

export class DefaultProllyTree implements ProllyTree {
  constructor(public root: Bucket) {}
}
