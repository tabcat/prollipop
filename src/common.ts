import { compareBytes } from "./compare.js";
import { AwaitIterable, KeyLike } from "./interface.js";
import { toKey } from "./utils.js";

/**
 * Finds the index of the first element to be greater than the target.
 * Returns the array length if the target is greater than all elements.
 * Returns 0 if the target is less than all elements.
 *
 * @param arr
 * @param target
 * @param compare
 * @returns
 */
export function findUpperBound<T, U>(
  arr: T[],
  target: U,
  compare: (a: T, b: U) => number,
) {
  let low = 0;
  let high = arr.length - 1;

  while (low <= high) {
    const mid = (low + high) >>> 1;
    const cmp = compare(arr[mid]!, target);

    if (cmp <= 0) low = mid + 1;
    else high = mid - 1;
  }

  return low;
}

/**
 * Ensures that keys is sorted and duplicate free.
 * Handles empty KeyLike arrays.
 *
 * @param keys
 * @returns
 */
export async function* ensureSortedKeysIterable(
  keys: AwaitIterable<KeyLike[]>,
) {
  let previous: Uint8Array | null = null;

  for await (const _keys of keys) {
    if (_keys.length === 0) continue;

    for (let k of _keys) {
      const key = toKey(k);
      if (previous != null && compareBytes(previous, key) >= 0) {
        throw new Error("keys are unsorted or duplicate.");
      }

      previous = key;
    }

    yield _keys;
  }
}
