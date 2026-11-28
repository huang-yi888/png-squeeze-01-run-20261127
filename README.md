# png-squeeze-01-run-20261127 entry

Lossless PNG squeezer: `main.ts` decodes each 1280x720 screenshot and writes the smallest exact
PNG it finds among palette/colour-type reductions, per-row adaptive (MSAD and entropy) and fixed
filters, and zlib level-9 streams. Every pixel channel, including fully transparent pixels'
colour, is preserved exactly.
