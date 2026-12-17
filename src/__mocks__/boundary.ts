import { vi } from "vitest";
import { Entry, Hasher } from "../interface.js";

// mock for boundary.js
// exports a createIsBoundary function that returns true if the key is odd and level is 0
export const createIsBoundary = vi.fn(
  (_hasher: Hasher, _average: number, level: number) => {
    return ({ key }: Entry) => {
      return (
        new DataView(key.buffer, key.byteOffset, 4).getUint32(0) % 2 === 1 &&
        level === 0
      );
    };
  },
);

export const closes = (
  entryIsBoundary: boolean,
  previousIsBoundary: boolean,
): boolean => entryIsBoundary && !previousIsBoundary;

export const lastCloses = (
  isBoundary: (entry: Entry) => boolean,
  entries: Entry[],
): boolean => {
  const last = entries[entries.length - 1];
  if (last == null) return false;
  const previous = entries[entries.length - 2];
  return closes(isBoundary(last), previous == null || isBoundary(previous));
};
