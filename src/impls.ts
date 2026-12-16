import { BUCKET_VERSION } from "./constants.js";
import {
  Addressed,
  Bucket,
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
  #addressed: Addressed;
  readonly v = BUCKET_VERSION;

  constructor(
    readonly average: number,
    readonly level: number,
    readonly entries: Entry[],
    addressed: Addressed,
    readonly mh: number,
  ) {
    this.#addressed = addressed;
  }

  getAddressed(): Addressed {
    return this.#addressed;
  }
}

export class DefaultBucket implements Bucket {
  #addressed: Addressed;
  #context: BucketContext;
  readonly v = BUCKET_VERSION;

  constructor(
    readonly average: number,
    readonly level: number,
    readonly entries: Entry[],
    addressed: Addressed,
    context: BucketContext,
    readonly mh: number,
  ) {
    this.#addressed = addressed;
    this.#context = context;
  }

  getAddressed(): Addressed {
    return this.#addressed;
  }

  getContext(): BucketContext {
    return this.#context;
  }
}

export class DefaultProllyTree implements ProllyTree {
  constructor(public root: Bucket) {}
}
