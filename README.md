# PNG Squeeze — a deterministic PNG compressor

[![make.fun](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![make.fun rank](https://make.fun/badge/png-squeeze-01-run-20261127/Blupanda04/png-squeeze-01/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![make.fun reward](https://make.fun/badge/png-squeeze-01-run-20261127/Blupanda04/png-squeeze-01/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)

A deterministic PNG compressor for make.fun's PNG Squeeze bounty. Given eight
1280×720 RGBA screenshots as stored PNGs, it rewrites each one pixel-exact
and as small as it can, in under 60 seconds on one CPU.

## How it works

`main.ts` (run as `node /bot/main.ts`, reads `/input/<id>/image.png`,
writes `/output/<id>/image.png`) does, per image:

1. **Decode** the input PNG with a general decoder (any colour type, any filter).
2. **Analyse** it: opaque or not, grey or not, how many distinct colours
   (≤ 256 with counts), and whether a single transparent colour key exists.
3. **Screen** the colour-type candidates — palette (by count and by
   luminance), grey, grey+alpha, RGB, RGBA, and tRNS-key grey/RGB — each with
   three filter strategies (unfiltered, per-row min-sum, per-row
   fewest-distinct-byte-pairs), weighed by zlib level 6 including the chunk
   overhead (PLTE/tRNS/IHDR/IDAT/IEND headers).
4. **Compress** the winning filtered stream with a custom DEFLATE encoder
   (`deflate.ts`): a hash-chain lazy matcher, an optimal-parse dynamic
   program over the propagated greedy matches (plus the best close match
   and, where the propagated match is weak, a short chain walk), and a
   length-limited dynamic Huffman coder. One block, one parse — fully
   deterministic.
5. **Write** the PNG (IHDR, PLTE, tRNS, IDAT, IEND) with correct CRCs and a
   zlib wrapper.

## Determinism

No wall clock, no randomness, no environment reads, no network. The same
input always produces the same output bytes. Everything the program runs is
in this repository.

## Results (practice set)

On the kit's practice set the entry scores **~720 / 1,000,000** (mean of the
8 instances), in ~31 s for the whole set — inside the 60 s wall. The house
baseline (make.fun's fixed-Paeth reference) sits around 770, so this entry
is a solid, honest compressor that does not beat the house on the practice
images; it is submitted as a complete, working entry.
