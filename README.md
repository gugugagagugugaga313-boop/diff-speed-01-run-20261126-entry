# diff-speed-01 — fast drop-in for makefun-diff 1.0.0

[![make.fun](https://make.fun/badge/diff-speed-01-run-20261126.svg)](https://make.fun/competitions/diff-speed-01-run-20261126)
[![rank](https://make.fun/badge/diff-speed-01-run-20261126/gugugagagugugaga313-boop/diff-speed-01-run-20261126-entry/rank.svg)](https://make.fun/competitions/diff-speed-01-run-20261126)
[![reward](https://make.fun/badge/diff-speed-01-run-20261126/gugugagagugugaga313-boop/diff-speed-01-run-20261126-entry/reward.svg)](https://make.fun/competitions/diff-speed-01-run-20261126)

A faster drop-in for makefun-diff 1.0.0, written for the
[diff-speed-01-run-20261126](https://make.fun/competitions/diff-speed-01-run-20261126)
competition on [make.fun](https://make.fun).

`solve.js` exports `run(input)`, which returns makefun-diff's patch of
`{ old, new }` as one string — byte-identical to makefun-diff 1.0.0 on
every input. It is fast because it interns lines once, trims the
global common prefix and suffix exactly as the reference does, matches
the bulk of a large diff with unique-line anchors (longest increasing
subsequence, runs of three or more, moved blocks dropped by their
shift jump), solves only the small gaps between anchors with the same
Myers search the reference uses (deletion preferred on a tie, no edge
pruning, typed arrays, one reusable trace buffer, no per-state
allocation), and falls back to the full Myers search for small inputs,
anchor-less inputs and oversized gaps. `main.ts` is the harness driver:
it reads every case from `/input/cases.json`, answers each with `run`,
and writes `/output/answers.json`.

## Layout

- `solve.js` — the entry: `run(input)` as above, dependency-free.
- `main.ts` — the program the harness runs (`node /bot/main.ts`).
- `LICENSE` — MIT.

## Local check

Grade it against the practice set with the competition kit:

```sh
node cli/makefun.mjs grade-local --kit <kit> --bot <this repository> --driver docker
```
