export function hasVectorSignal(vec, dimensions = vec?.length) {
  if ((!Array.isArray(vec) && !(vec instanceof Float32Array))
      || !Number.isInteger(dimensions) || dimensions <= 0 || vec.length !== dimensions) return false;
  let nonzero = false;
  for (const value of vec) {
    if (typeof value !== 'number' || !Number.isFinite(Math.fround(value))) return false;
    if (Math.fround(value) !== 0) nonzero = true;
  }
  return nonzero;
}

export function decodeVectorBlob(blob) {
  if (blob instanceof Float32Array) return blob;
  if (Array.isArray(blob)) {
    return hasVectorSignal(blob) ? Float32Array.from(blob) : new Float32Array(0);
  }
  const bytes = blob instanceof Uint8Array ? blob
    : typeof blob === 'string' ? Buffer.from(blob, 'base64') : null;
  if (!bytes?.byteLength || bytes.byteLength % Float32Array.BYTES_PER_ELEMENT !== 0) return new Float32Array(0);
  return new Float32Array(Uint8Array.from(bytes).buffer);
}

export function encodeVectorBlob(vec) {
  if (!hasVectorSignal(vec)) return Buffer.alloc(0);
  const floats = vec instanceof Float32Array ? vec : Float32Array.from(vec);
  return Buffer.from(floats.buffer, floats.byteOffset, floats.byteLength);
}
