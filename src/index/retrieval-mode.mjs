export function retrievalMode(value) {
  if (value === undefined) return 'v3';
  return value === 'v1' || value === 'v2' || value === 'v3' || value === 'v4' || value === 'v5' ? value : null;
}

export function isModernRetrieval(value) {
  return value === 'v2' || value === 'v3' || value === 'v4' || value === 'v5';
}

export function isV3OrHigher(value) {
  return value === 'v3' || value === 'v4' || value === 'v5';
}
