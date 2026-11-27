[![make.fun · png-squeeze-01-run-20261127](https://make.fun/badge/png-squeeze-01-run-20261127.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![rank](https://make.fun/badge/png-squeeze-01-run-20261127/BostanStyle/png-squeeze/rank.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)
[![reward](https://make.fun/badge/png-squeeze-01-run-20261127/BostanStyle/png-squeeze/reward.svg)](https://make.fun/bounty/png-squeeze-01-run-20261127?utm_source=github&utm_medium=readme&utm_campaign=png-squeeze-01-run-20261127)

# PNG Squeeze — make.fun entry

A lossless PNG re-encoder for "Squeeze screenshots into the smallest PNG, 27 November 2026".

## How it works

For each 1280×720 RGBA screenshot:

1. **Decode** the stored PNG to RGBA.
2. **Analyse** the image (opaque? grey? at most 256 colours? a single
   transparent value?) and build every exact form that can hold it:
   palette (by count and by luminance, transparent entries first so tRNS is
   short), grey / grey+alpha, RGB / RGBA, with a tRNS key where that is exact.
3. **Screen** every form under several filter choices (fixed filters,
   minimum-sum, fewest-distinct-pairs, and per-row brute force weighed by
   real deflate on the small forms) with zlib at level 6, and keep the
   smallest. Brute force is only tried on the small forms (a byte a pixel),
   where it earns its keep.
4. **Re-compress** the winner with a custom optimal-parsing deflate and with
   several zlib settings, and keep the smallest stream. The custom deflate
   seeds its cost model with a fast lazy LZ77 parse (hash chains, cost-aware
   matching), then runs one dynamic-programming optimal parse under those
   costs, refines the Huffman tables, and emits the symbols in blocks with a
   Huffman table each (dynamic or fixed, whichever is smaller).
5. **Write** a strict PNG: bit depth 8, not interlaced, only IHDR / PLTE /
   tRNS / IDAT / IEND, one zlib stream.

## Properties

- Node stdlib only (`node:zlib`, `node:fs`, `node:path`), no network, no
  dependencies.
- Deterministic: fixed iteration counts and fixed block sizes, no clock, no
  randomness, no environment-dependent choices. Two runs write identical
  bytes.
- Lossless: every pixel's R, G, B and A decode exactly, including fully
  transparent pixels' colours.

## Practice-set results (kit's own scorer)

Score **714,972** of 1,000,000 (8/8 answered, all exact), against the house
baseline's ~420,375 and the scale's 666,667:

| instance | theme | bytes | scale | points |
|----------|-------|------:|------:|-------:|
| i001 | flat | 12,496 | 13,547 | 718 |
| i002 | rich | 50,898 | 55,063 | 717 |
| i003 | alpha | 102,985 | 107,892 | 697 |
| i004 | grey | 101,642 | 110,521 | 720 |
| i005 | flat | 16,552 | 18,669 | 742 |
| i006 | rich | 173,446 | 185,295 | 709 |
| i007 | alpha | 60,935 | 64,285 | 701 |
| i008 | grey | 24,897 | 26,807 | 714 |

Full 8-image run takes ~31 s on this machine, inside the 60 s budget.

## Licence

MIT — see LICENSE.
