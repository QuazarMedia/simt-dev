/**
 * Deterministic zero-dependency spectral primitives:
 *  - Modified Gram-Schmidt QR (`mgsQr`)
 *  - Cyclic Jacobi symmetric eigensolver (`jacobiSymmetricEigen`)
 *  - Row-wise Int8 symmetric quantization (`quantizeRows`)
 */

export function mgsQr(cols, rows) {
  const nCols = cols.length;
  const out = cols.map((c) => Float64Array.from(c));
  for (let j = 0; j < nCols; j += 1) {
    const vj = out[j];
    for (let i = 0; i < j; i += 1) {
      const ui = out[i];
      let dot = 0;
      for (let r = 0; r < rows; r += 1) dot += ui[r] * vj[r];
      for (let r = 0; r < rows; r += 1) vj[r] -= dot * ui[r];
    }
    let norm = 0;
    for (let r = 0; r < rows; r += 1) norm += vj[r] * vj[r];
    norm = Math.sqrt(norm);
    if (norm > 1e-12) {
      const inv = 1 / norm;
      for (let r = 0; r < rows; r += 1) vj[r] *= inv;
    } else {
      for (let r = 0; r < rows; r += 1) vj[r] = 0;
    }
  }
  return out;
}

export function jacobiSymmetricEigen(mat, n) {
  const A = Float64Array.from(mat);
  const V = new Float64Array(n * n);
  for (let i = 0; i < n; i += 1) V[i * n + i] = 1;

  for (let sweep = 0; sweep < 20; sweep += 1) {
    let offDiag = 0;
    for (let p = 0; p < n; p += 1) {
      for (let q = p + 1; q < n; q += 1) {
        const apq = A[p * n + q];
        offDiag += apq * apq;
        if (Math.abs(apq) <= 1e-12) continue;
        const app = A[p * n + p];
        const aqq = A[q * n + q];
        const tau = (aqq - app) / (2 * apq);
        const t = tau >= 0
          ? 1 / (tau + Math.sqrt(1 + tau * tau))
          : -1 / (-tau + Math.sqrt(1 + tau * tau));
        const c = 1 / Math.sqrt(1 + t * t);
        const s = t * c;

        A[p * n + p] = app - t * apq;
        A[q * n + q] = aqq + t * apq;
        A[p * n + q] = 0;
        A[q * n + p] = 0;

        for (let r = 0; r < n; r += 1) {
          if (r === p || r === q) continue;
          const arp = A[r * n + p];
          const arq = A[r * n + q];
          const nrp = c * arp - s * arq;
          const nrq = s * arp + c * arq;
          A[r * n + p] = nrp;
          A[p * n + r] = nrp;
          A[r * n + q] = nrq;
          A[q * n + r] = nrq;
        }
        for (let r = 0; r < n; r += 1) {
          const vrp = V[r * n + p];
          const vrq = V[r * n + q];
          V[r * n + p] = c * vrp - s * vrq;
          V[r * n + q] = s * vrp + c * vrq;
        }
      }
    }
    if (offDiag <= 1e-20) break;
  }

  const pairs = [];
  for (let i = 0; i < n; i += 1) {
    pairs.push({ val: Math.max(0, A[i * n + i]), idx: i });
  }
  pairs.sort((a, b) => b.val - a.val || a.idx - b.idx);
  return { pairs, vectors: V };
}

export function quantizeRows(rows, k) {
  const n = rows.length;
  const scales = new Float32Array(n);
  const quant = new Int8Array(n * k);
  for (let i = 0; i < n; i += 1) {
    const row = rows[i];
    let maxAbs = 0;
    for (let j = 0; j < k; j += 1) {
      const a = Math.abs(row[j]);
      if (a > maxAbs) maxAbs = a;
    }
    const scale = maxAbs > 1e-12 ? maxAbs / 127 : 0;
    scales[i] = scale;
    if (scale > 0) {
      const inv = 1 / scale;
      const base = i * k;
      for (let j = 0; j < k; j += 1) {
        quant[base + j] = Math.max(-127, Math.min(127, Math.round(row[j] * inv)));
      }
    }
  }
  return { scales, quant };
}
