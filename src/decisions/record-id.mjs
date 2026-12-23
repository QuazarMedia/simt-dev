// The one spelling of a record id. A filename, a heading or a citation may pad the number
// further (adr-tools writes `0001`), and every boundary that reads an id passes it here, so
// that all of them name the same record. A leaf module: the key functions, the frontmatter
// reader and the index all import it.

/** `ADR-0001` and `adr-001` are `ADR-001`; text that is not a record id is only upper-cased. */
export function canonicalId(value) {
  return String(value).trim().toUpperCase()
    .replace(/^ADR-(\d{3,})$/, (_, digits) => `ADR-${digits.replace(/^0+/, '').padStart(3, '0')}`);
}
