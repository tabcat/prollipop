# prollipop 🍭

A modded [Prolly-tree](https://www.dolthub.com/blog/2024-03-03-prolly-trees/) implementation in Typescript.

## Features

- **Efficient diff** - yields entry and bucket diffs!
- **Powerful cursor api** - climb 🌳s like a pro
- **Structural validation** - codec is aware of tree context

## Project Status

It's in a decent state but have not done performance analysis. API breaks will result in major version change.

I haven't tested with non-local blockstores. Things may not work well with networked blockstores.

## Data-structure

This package implements a modded prolly-tree in Typescript. Most relevant code is in [`src/mutate.ts`](https://github.com/tabcat/prollipop/blob/master/src/mutate.ts) and [`src/diff.ts`](https://github.com/tabcat/prollipop/blob/master/src/diff.ts).

mods:

<!-- - (number, uint8array) tuples for keys -->

- right-side backbone
- key-defined boundaries instead of rolling-hash
- closing rule: a boundary closes its bucket only if the previous key is not a boundary, so every bucket but a level's last has at least two entries and every tree has a root
- canonical buckets: decoding rejects any bytes that are not the canonical DAG-CBOR encoding of the bucket

`mutate` and `diff` are tested against an independent reference builder on
random histories: the same entries give the same tree whatever the history,
bucket bytes are canonical, and diffs are exact.

## Install

`npm install prollipop`

Requires blockstores implementing interface-blockstore v7 (Helia 7+, blockstore-level 4+, blockstore-core 7+). Trees written by 4.0.0 do not load; rebuild them from their entries. Values are CIDs (use identity CIDs for small inline values), and every link in a bucket is a dag-cbor CID link, so IPLD tools see the whole tree.

prollipop ships no hash implementation. A `Hasher` is a multihash `code` and a synchronous `encode` that returns the raw digest, the same fields as multiformats' `SyncMultihashHasher`. A tree has two: `address` hashes bucket bytes into their CIDs, and `boundary` hashes keys for the closing rule and defaults to `address`. A new tree is given them; a bucket store is given every hasher it should decode with, and a loaded tree takes its hashers from the store. For example sha2-256 from `@noble/hashes`:

```ts
import { sha256 } from "@noble/hashes/sha2.js";
import { createBucketStore, createEmptyTree, loadTree } from "prollipop";

const hasher = { code: 0x12, encode: sha256 };
const store = createBucketStore(blockstore, { hashers: [hasher] });
const tree = createEmptyTree({ hashers: { address: hasher } });
// later
const loaded = await loadTree(store, root);
```

A store reads only buckets made with its hashers, matched by multihash code; `mutate` checks the store has both of the tree's before it starts.

multiformats' own `sha256` does not fit: in browsers it hashes asynchronously.

prollipop reads and writes buckets through a bucket store. `createBucketStore(blockstore, { hashers })` makes one over a blockstore. Functions that only read take `Pick<BucketStore, "get">`; `mutate` and `merge` build buckets, so they also take `hashers`. A store's `get` decodes a bucket and checks everything its bytes alone decide (canonical DAG-CBOR, bucket shape, sorted keys, child links, and the closing rule within the bucket), and reports in `isClosed` whether its last key closes it, so a wrapper around it can cache decoded buckets by CID and skip that work on repeat reads. Buckets passed to `put` were built by prollipop, so a cache can keep them as they are. Wherever a bucket is loaded, prollipop checks it against its place in the tree (hashers, level, key range, and whether it must be closed), cached or not.

Stores are trusted: a store must return the bucket a CID addresses, checked as the default store checks it. The default store trusts its blockstore: every block in a blockstore is expected to have been verified against its CID before it was written, so bucket bytes are not hashed again when they are read. Helia's blockstore verifies blocks fetched from the network, and prollipop hashes every bucket it builds. If you write blocks to a blockstore yourself, verify them first.

## Build

`pnpm install && pnpm build`

## Usage

**See [usage.test.ts](https://github.com/tabcat/prollipop/blob/master/test/usage.test.ts)!!!**

**API [docs](https://tabcat.github.io/prollipop/)**

## Learning Resources:

As you can see from the list below, a lot of ideas have been stolen from the [Dolt](https://www.dolthub.com/) project's blog so be sure to check them out!

- [Prolly Trees](https://www.dolthub.com/blog/2024-03-03-prolly-trees/)
  - author: [Tim Sehn](https://github.com/timsehn)
  - implementation: [dolt](https://github.com/dolthub/dolt)
  - relevance: great introduction to prolly-trees

- [Prolly Tree PoC and technical writeup](https://github.com/waku-org/research/issues/78)
  - author: [ABresting](https://github.com/ABresting)
  - implementation: [Prolly-tree-Waku-Message](https://github.com/ABresting/Prolly-Tree-Waku-Message)
  - relevance: Custom implementation of prolly-tree with right side backbone

- [Merklizing the key/value store for fun and profit](https://joelgustafson.com/posts/2023-05-04/merklizing-the-key-value-store-for-fun-and-profit)
  - author: [Joel Gustafson](https://joelgustafson.com/)
  - implementation: [okra-js](https://github.com/canvasxyz/okra-js/tree/main/packages/okra)
  - relevance: content-defined merkle trees: A node is the first child of its parent if u32(node.hash[0..4]) < (2^32 / Q).

- [Efficient Diff on Prolly-trees](https://www.dolthub.com/blog/2020-06-16-efficient-diff-on-prolly-trees/)
  - author: [Aaron Son](https://github.com/reltuk)
  - implementation: [dolt](https://github.com/dolthub/dolt)
  - relevance: excellent visual examples for prolly-tree diffs

- [Only Consider Keys](https://docs.dolthub.com/architecture/storage-engine/prolly-tree#only-consider-keys)
  - author: [Tim Sehn](https://github.com/timsehn)
  - implementation: [dolt](https://github.com/dolthub/dolt)
  - relevance: only consider keys for chunk boundary, not keys + values

<!-- I undid this change, keys are just bytes now. -->
<!-- - [Range-Based Set Reconciliation](https://logperiodic.com/rbsr.html)
  - author: [Doug Hoyte](https://hoytech.com/about)
  - relevance: Negantrophy section uses [number, hash] tuples as keys -->

### Additional Resources:

- https://github.com/canvasxyz/okra?tab=readme-ov-file#design
- https://github.com/ipld/ipld/blob/prolly-trees/specs/advanced-data-layouts/prollytree/spec.md
- https://github.com/mikeal/prolly-trees
