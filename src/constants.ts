export const DEFAULT_AVERAGE = 32;
export const MAX_UINT32 = 2 ** 32 - 1;
/**
 * The level is hashed as a single byte when deciding boundaries. With the
 * closing rule every non-head bucket has at least two entries, so a tree
 * needs more than 2^254 entries to go past this level.
 */
export const MAX_LEVEL = 255;

/**
 * The bucket format version written and accepted.
 */
export const BUCKET_VERSION = 1;
