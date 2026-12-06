// The one rule for a model name, in a leaf module because the two files that enforce it
// cannot import each other: `manifest/schema.mjs` checks a declaration before any reader
// trusts it, and `finetune/store.mjs` creates the directory the name spells. The store
// reads the manifest through `projection/manifest.mjs`, which imports the schema, so the
// pattern cannot live in either without a cycle.

/** A name that is safe to use as a directory and readable in a remedy. Upper case is
 *  allowed because the registry is a map, not a path convention; the store directory is
 *  created from the name verbatim. */
export const MODEL_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;
