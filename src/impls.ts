import { BUCKET_VERSION } from "./constants.js";
import {
  Addressed,
  Bucket,
  Context,
  Entry,
  Hasher,
  ProllyTree,
} from "./interface.js";

export class DefaultEntry implements Entry {
  constructor(
    readonly key: Entry["key"],
    readonly val: Entry["val"],
  ) {}
}

export class DefaultBucket implements Bucket {
  #addressed: Addressed;
  #context: Context;
  readonly v = BUCKET_VERSION;

  constructor(
    readonly average: number,
    readonly level: number,
    readonly entries: Entry[],
    addressed: Addressed,
    context: Context,
    readonly mh: number,
  ) {
    this.#addressed = addressed;
    this.#context = context;
  }

  getAddressed(): Addressed {
    return this.#addressed;
  }

  getContext(): Context {
    return this.#context;
  }
}

export class DefaultProllyTree implements ProllyTree {
  constructor(
    public root: Bucket,
    readonly addressHasher: Hasher,
    readonly boundaryHasher: Hasher,
  ) {}
}
