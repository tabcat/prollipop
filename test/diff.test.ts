import { describe, expect, it, vi } from "vitest";
import { diff } from "../src/diff.js";
import { blockstore, emptyBucket } from "./helpers/constants.js";
import { testHashers } from "./helpers/hashers.js";
import { oddTree, oddTreeEntries, oddTreeState } from "./helpers/odd-tree.js";
import { storeOf } from "./helpers/store.js";

vi.mock("../src/boundary.js");

describe("diff", () => {
  it("yields nothing for two identical trees", async () => {
    for await (const _ of diff(storeOf(blockstore), oddTree, oddTree)) {
      expect.fail();
    }
  });

  it("yields the different entries and buckets", async () => {
    const hex = (u: Uint8Array) => Buffer.from(u).toString("hex");
    const entries: unknown[] = [];
    const removed: string[] = [];
    const added: string[] = [];

    for await (const d of diff(storeOf(blockstore), oddTree, {
      root: emptyBucket,
      hashers: testHashers,
    })) {
      entries.push(...d.entries);
      for (const [r, a] of d.buckets) {
        r != null && removed.push(hex(r.getAddressed().cid.multihash.digest));
        a != null && added.push(hex(a.getAddressed().cid.multihash.digest));
      }
    }

    expect(entries).to.deep.equal(oddTreeEntries.map((e) => [e, null]));
    expect(added).to.deep.equal([
      hex(emptyBucket.getAddressed().cid.multihash.digest),
    ]);
    expect(removed.sort()).to.deep.equal(
      oddTreeState
        .flat()
        .map((b) => hex(b.getAddressed().cid.multihash.digest))
        .sort(),
    );
  });
});
