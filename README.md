# png-squeeze: smallest lossless PNG for screenshots

[![Bounty](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![Rank](https://make.fun/badge/png-squeeze-01-run-20261127/dajinxiaodui/png-squeeze-01-run-20261127-28-nov-2026/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)
[![Reward](https://make.fun/badge/png-squeeze-01-run-20261127/dajinxiaodui/png-squeeze-01-run-20261127-28-nov-2026/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127)

Lossless PNG re-encoder for 1280x720 RGBA screenshots, written for
[make.fun's "Squeeze screenshots into the smallest PNG, 27 November 2026" bounty](https://make.fun/bounty/png-squeeze-01-run-20261127).
It picks the smallest exact colour form per image (palette, grey/grey+alpha,
RGB/RGBA, with a tRNS key for a single transparent value), screens per-row
filter choices (fixed, minimum-sum, fewest-pairs, and brute force judged by
zlib), and writes the winner with an optimal-parsing DEFLATE encoder
(hash-chain LZ77, shortest-path parsing, package-merge length-limited Huffman
codes, dynamic or fixed block), falling back to zlib level 9 whenever that
wins. Deterministic: no clock, no randomness, fixed work budgets, so two runs
on the same set write byte-identical files.

Practice-set score (kit's local grader): **722,102** — house baseline
fixed-paeth scores 420,399 on the same set.

## Run

```sh
mkdir -p out && MAKEFUN_INPUT_DIR=practice/input MAKEFUN_OUTPUT_DIR=out node main.ts
```

`main.ts` runs on Node 22 as-is (plain JavaScript). It reads
`/input/<id>/image.png` (or `$MAKEFUN_INPUT_DIR`) and writes
`/output/<id>/image.png` (or `$MAKEFUN_OUTPUT_DIR`), one 1280x720 screenshot
per instance, inside a 60-second wall budget for a set of 8.

## How it works

- **Colour forms**: at most 256 colours becomes a palette (ordered by count,
  luminance, or first appearance, transparent entries first so tRNS stays
  short); all-grey images become grey or grey+alpha; a single fully
  transparent value no opaque pixel uses becomes a tRNS key instead of an
  alpha channel.
- **Filters**: every row unfiltered, one fixed filter, or each row its own by
  the minimum-sum heuristic, fewest distinct byte pairs, or brute force
  (each of the five filters compressed by zlib level 4 after the 32 KiB
  written before it). Candidates are weighed by zlib level 6 plus their
  PLTE/tRNS chunk bytes.
- **DEFLATE**: hash-chain LZ77 matching (long chain on small inputs, where
  each byte saved is worth the most points), a lazy first pass for Huffman
  costs, then shortest-path optimal parsing re-costed from the parse it
  finds, and one dynamic-Huffman block (a fixed-Huffman block of the same
  parse is tried too). Huffman code lengths come from the package-merge
  algorithm, so they are optimal under the 15-bit cap and always form a
  complete prefix code.

## Optional: earn referral rewards, a second way to make money

Sign up through [my referral link](https://make.fun/r/qtgxrqfw) and we both
earn when you win bounties.
