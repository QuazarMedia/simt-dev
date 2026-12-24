# Plan 0026, EM08: file windows beside commit vectors

Run on 2026-12-24. **Verdict: not shipped.** File windows add to commit vectors, but they do
not measurably beat the single file vector that already ships beside them, and they need 6 to
10 times as many vectors. No code changed.

## What was run

- **Panel:** the development panel, 210 commits of simt-echo, fastify and simt-dev, 804 prompts,
  210 of them plain-words. This is the panel the ranking constants were chosen on, so these
  figures compare arms with each other. They do not estimate a gain on unseen repositories.
- **Pipeline:** the served `v3` ranking with the lead kept, one index built at the parent of
  each commit.
- **Windows:** up to 16 per file, 800 characters each, prefixed with the path and read up to
  256 tokens by the bundled model. A file scores as its best window.

## Plain-words prompts, against `v3` without embeddings

| Arm | Gain in mean reciprocal rank | 95% interval | Severe losses |
| --- | --- | --- | --- |
| Commit vectors | +0.054 | +0.039 to +0.070 | 2 of 210, 1.0% |
| Commit vectors and the single file vector (shipped) | +0.067 | +0.050 to +0.085 | 2 of 210, 1.0% |
| Commit vectors and file windows | +0.071 | +0.055 to +0.090 | 1 of 210, 0.5% |

Paired over the same prompts:

| Difference | Mean | 95% interval |
| --- | --- | --- |
| Windows over commit vectors alone | +0.018 | +0.009 to +0.027 |
| Windows over the shipped pair | +0.005 | -0.002 to +0.013 |

## Cost

At the first commit measured in each of the seven shards:

| Files | Windows | Windows per file | Embedding time |
| --- | --- | --- | --- |
| 283 | 1,730 | 6.1 | 91 s |
| 385 | 2,514 | 6.5 | 121 s |
| 415 | 4,272 | 10.3 | 216 s |
| 615 | 4,901 | 8.0 | 245 s |
| 735 | 6,112 | 8.3 | 300 s |
| 963 | 8,172 | 8.5 | 363 s |
| 1,559 | 13,253 | 8.5 | 410 s |

The times are upper bounds: seven shards shared one machine. The counts do not depend on load.
A vector has 384 dimensions, 1.5 KB at four bytes each, so the windows of these trees take
2.7 to 20 MB before any storage overhead, where one vector per file takes 0.4 to 2.4 MB.

## Decision

The slice's conditions, an interval above 0 over commit vectors and severe losses within 3%,
are both met. They were written before EM05 kept the single file vector, so they compare
windows with a ranking nobody runs. Against the ranking that ships, the interval includes 0,
and the cost falls on every index build.

The single file vector stays. It added +0.013 (+0.006 to +0.021) beside commit vectors in EM05.
