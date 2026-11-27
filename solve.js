// Fast drop-in for makefun-diff 1.0.0.
//
// run(input) returns makefun-diff's patch of { old, new } as one string,
// byte-identical to the reference on every input. The patch format, the
// line model (split after every '\n' only) and the edit script (common
// prefix, then common suffix, then Myers's greedy search with the
// deletion preferred when a deletion and an insertion reach the same
// point, no edge-diagonal pruning, snakes followed to the end) are the
// reference's own rules, reimplemented here from scratch.
//
// How it is fast. The reference spends its time in its Myers search,
// which explores a quadratic number of (edit, diagonal) states while
// allocating a linked path object per state. This implementation keeps
// the same search, but only where it is cheap:
//
//   * Lines are interned once (one Map lookup per line) and compared
//     as small integers from then on.
//   * The global common prefix and suffix are trimmed first, exactly
//     as the reference does, so a repeated run that the trimming
//     resolves keeps the reference's placement of its length change.
//   * On a large middle slice, most lines are matched by anchors:
//     lines that occur exactly once in each text, taken in their
//     longest increasing order, and kept only where they form runs of
//     at least three consecutive matches whose shift (new minus old
//     position) stays close to the previous run's shift. A run whose
//     shift jumps is a moved block, not a match, and is dropped, so
//     it falls into a gap instead of forcing a wrong alignment.
//   * Between anchors only small gaps are left, and each gap is
//     solved with the exact same Myers search (same tie-break, same
//     snakes), on typed arrays with a single reusable trace buffer
//     and no per-state allocation.
//   * Small inputs, anchor-less inputs and oversized gaps fall back
//     to the full Myers search on the whole middle slice, so the
//     answer never depends on the anchors being present.
//   * The patch is emitted from line indices with one join at the
//     end; no string is built while searching.

/** Kept / deleted / inserted, as the patch writes them. */
const KEEP = 0;
const DEL = 1;
const INS = 2;

/** How many kept lines a hunk shows before and after a change run. */
const CONTEXT = 3;

/** A run of at least this many consecutive anchors is trusted. */
const MIN_RUN = 3;

/** A run whose shift jumps by more than this from the previous kept
 *  run is a moved block, not a match, and is dropped. */
const MAX_SHIFT_JUMP = 32;

/** Middle slices up to this many lines take the full search. */
const SMALL_SLICE = 6000;

/** A gap longer than this (old + new lines) falls back to the full
 *  search instead of being solved as a gap. */
const MAX_GAP = 2000;

/** Total gap-search work above this falls back to the full search. */
const MAX_GAP_WORK = 1000000;

/** Split a text into its lines, each with its '\n' (the last one
 *  without, when the text does not end in one). Every distinct line
 *  gets one integer id, shared by both texts of a case. */
function tokenize(text, ids, strs, map) {
  const n = ids.length;
  let pos = 0;
  let i = 0;
  const len = text.length;
  while (pos < len) {
    const nl = text.indexOf('\n', pos);
    let line;
    if (nl === -1) {
      line = text.slice(pos);
      pos = len;
    } else {
      line = text.slice(pos, nl + 1);
      pos = nl + 1;
    }
    let id = map.get(line);
    if (id === undefined) {
      id = strs.length;
      map.set(line, id);
      strs.push(line);
    }
    ids[i++] = id;
  }
  return i;
}

function countLines(text) {
  if (text.length === 0) return 0;
  let n = 0;
  let pos = 0;
  for (;;) {
    const nl = text.indexOf('\n', pos);
    if (nl === -1) return n + 1;
    n++;
    pos = nl + 1;
    if (pos >= text.length) return n;
  }
}

/** Myers's greedy search on two integer line arrays, with the
 *  reference's tie-break (a deletion wins a tie with an insertion)
 *  and no edge-diagonal pruning. Returns the edit script as ops
 *  (KEEP / DEL / INS per line, in order) and its edit distance D.
 *  `trace` is a reusable buffer object { buf } holding the V traces
 *  of the searches that ran on it, grown as needed; its layout is
 *  triangular, offset(d) = d * (d + 1) / 2, entry = x + 1 (0 means
 *  that diagonal was unreachable at that step). */
function myersOps(a, b, trace) {
  const N = a.length;
  const M = b.length;
  if (N === 0 && M === 0) return { ops: new Uint8Array(0), d: 0 };
  const off = (d) => (d * (d + 1)) >> 1;
  const ensure = (d) => {
    const need = off(d + 1);
    if (need <= trace.buf.length) return;
    let size = trace.buf.length * 2;
    while (size < need) size *= 2;
    const next = new Int32Array(size);
    next.set(trace.buf);
    trace.buf = next;
  };
  if (trace.buf.length < off(65)) {
    const next = new Int32Array(off(65));
    next.set(trace.buf);
    trace.buf = next;
  }
  const buf = () => trace.buf;
  let D = -1;
  {
    let x = 0;
    let y = 0;
    while (x < N && y < M && a[x] === b[y]) {
      x++;
      y++;
    }
    buf()[0] = x + 1;
    if (x === N && y === M) D = 0;
  }
  outer: for (let d = 1; D < 0; d++) {
    ensure(d);
    const prevBase = off(d - 1);
    const curBase = off(d);
    const v = buf();
    for (let idx = 0; idx <= d; idx++) {
      const k = -d + (idx << 1);
      let xDel = -1;
      let xIns = -1;
      if (idx > 0) {
        const enc = v[prevBase + idx - 1];
        if (enc) {
          const px = enc - 1;
          if (px < N) xDel = px + 1;
        }
      }
      if (idx < d) {
        const enc = v[prevBase + idx];
        if (enc) {
          const px = enc - 1;
          if (px - (k + 1) < M) xIns = px;
        }
      }
      let x;
      if (xIns > xDel) x = xIns;
      else if (xDel >= 0) x = xDel;
      else {
        v[curBase + idx] = 0;
        continue;
      }
      let y = x - k;
      while (x < N && y < M && a[x] === b[y]) {
        x++;
        y++;
      }
      v[curBase + idx] = x + 1;
      if (x === N && y === M) {
        D = d;
        break outer;
      }
    }
  }
  // Walk the trace back from (N, M), rebuilding the script in reverse.
  const ops = new Uint8Array(N + M);
  let w = N + M;
  let x = N;
  let y = M;
  const v = buf();
  for (let d = D; d >= 1; d--) {
    const k = x - y;
    const prevBase = off(d - 1);
    let xDel = -1;
    let xIns = -1;
    const iDel = (k + d - 2) >> 1;
    const iIns = (k + d) >> 1;
    if (iDel >= 0 && iDel < d) {
      const enc = v[prevBase + iDel];
      if (enc) {
        const px = enc - 1;
        if (px < N) xDel = px + 1;
      }
    }
    if (iIns >= 0 && iIns < d) {
      const enc = v[prevBase + iIns];
      if (enc) {
        const px = enc - 1;
        if (px - (k + 1) < M) xIns = px;
      }
    }
    let stepX;
    let kind;
    if (xIns > xDel) {
      stepX = xIns;
      kind = INS;
    } else {
      stepX = xDel;
      kind = DEL;
    }
    const stepY = stepX - k;
    const snake = x - stepX;
    for (let s = 0; s < snake; s++) ops[--w] = KEEP;
    ops[--w] = kind;
    if (kind === DEL) {
      x = stepX - 1;
      y = stepY;
    } else {
      x = stepX;
      y = stepY - 1;
    }
  }
  for (let s = 0; s < x; s++) ops[--w] = KEEP;
  return { ops: ops.subarray(w), d: D };
}

/** The anchor solve for one middle slice: anchors plus exact Myers
 *  on the gaps. Counts are over the whole case (a line that also
 *  occurs in the trimmed prefix or suffix is never an anchor), while
 *  positions are slice-relative. Returns null when the anchors are
 *  not usable and the caller should run the full search instead. */
function anchorOps(a, b, trace, counts, prefix) {
  const N = a.length;
  const M = b.length;
  const { cntA, cntB, posB } = counts;
  // Lines occurring exactly once in each text, in old order, and
  // whose single new occurrence also lies inside this slice.
  const mA = [];
  const mB = [];
  for (let i = 0; i < N; i++) {
    const id = a[i];
    if (cntA[id] === 1 && cntB[id] === 1) {
      const j = posB[id] - prefix;
      if (j >= 0 && j < M) {
        mA.push(i);
        mB.push(j);
      }
    }
  }
  const U = mA.length;
  if (U === 0) return null;
  // Longest increasing subsequence of the new positions (patience).
  const tails = [];
  const tailsIdx = [];
  const prev = new Int32Array(U).fill(-1);
  for (let i = 0; i < U; i++) {
    const val = mB[i];
    let lo = 0;
    let hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (tails[mid] < val) lo = mid + 1;
      else hi = mid;
    }
    if (lo === tails.length) {
      tails.push(val);
      tailsIdx.push(i);
    } else {
      tails[lo] = val;
      tailsIdx[lo] = i;
    }
    prev[i] = lo > 0 ? tailsIdx[lo - 1] : -1;
  }
  const lisA = [];
  const lisB = [];
  {
    let cur = tailsIdx[tailsIdx.length - 1];
    const stack = [];
    while (cur >= 0) {
      stack.push(cur);
      cur = prev[cur];
    }
    for (let s = stack.length - 1; s >= 0; s--) {
      const i = stack[s];
      lisA.push(mA[i]);
      lisB.push(mB[i]);
    }
  }
  // Keep only runs of consecutive anchors, then drop any run whose
  // shift jumps from the previous kept run (a moved block).
  const kept = [];
  let prevShift = 0;
  for (let i = 0; i < lisA.length;) {
    let j = i;
    while (
      j + 1 < lisA.length &&
      lisA[j + 1] === lisA[j] + 1 &&
      lisB[j + 1] === lisB[j] + 1
    ) {
      j++;
    }
    const len = j - i + 1;
    if (len >= MIN_RUN) {
      const shift = lisB[i] - lisA[i];
      if (Math.abs(shift - prevShift) <= MAX_SHIFT_JUMP) {
        kept.push({ a0: lisA[i], b0: lisB[i], a1: lisA[j] + 1, b1: lisB[j] + 1, len });
        prevShift = shift;
      }
    }
    i = j + 1;
  }
  if (kept.length === 0) return null;
  // Gaps between kept runs; bail out when one is oversized.
  for (let g = 0; g <= kept.length; g++) {
    const ga0 = g === 0 ? 0 : kept[g - 1].a1;
    const ga1 = g === kept.length ? N : kept[g].a0;
    const gb0 = g === 0 ? 0 : kept[g - 1].b1;
    const gb1 = g === kept.length ? M : kept[g].b0;
    if (ga1 - ga0 + (gb1 - gb0) > MAX_GAP) return null;
  }
  const ops = new Uint8Array(N + M);
  let w = 0;
  let work = 0;
  let pa = 0;
  let pb = 0;
  for (let g = 0; g <= kept.length; g++) {
    const r = g === kept.length ? null : kept[g];
    const ga1 = r ? r.a0 : N;
    const gb1 = r ? r.b0 : M;
    if (ga1 > pa || gb1 > pb) {
      const go = ga1 - pa;
      const gn = gb1 - pb;
      if (go === gn) {
        let eq = true;
        for (let t = 0; t < go; t++) {
          if (a[pa + t] !== b[pb + t]) {
            eq = false;
            break;
          }
        }
        if (eq) {
          for (let t = 0; t < go; t++) ops[w++] = KEEP;
        } else {
          const res = myersOps(a.subarray(pa, ga1), b.subarray(pb, gb1), trace);
          ops.set(res.ops, w);
          w += res.ops.length;
          work += ((res.d + 1) * (res.d + 2)) >> 1;
        }
      } else if (go === 0) {
        for (let t = 0; t < gn; t++) ops[w++] = INS;
      } else if (gn === 0) {
        for (let t = 0; t < go; t++) ops[w++] = DEL;
      } else {
        const res = myersOps(a.subarray(pa, ga1), b.subarray(pb, gb1), trace);
        ops.set(res.ops, w);
        w += res.ops.length;
        work += ((res.d + 1) * (res.d + 2)) >> 1;
      }
      if (work > MAX_GAP_WORK) return null;
    }
    if (r) {
      for (let t = 0; t < r.len; t++) ops[w++] = KEEP;
      pa = r.a1;
      pb = r.b1;
    }
  }
  return ops.subarray(0, w);
}

/** makefun-diff's patch of input { old, new }, as one string. */
export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }
  const n = countLines(input.old);
  const m = countLines(input.new);
  const map = new Map();
  const strs = [];
  const A = new Int32Array(n);
  const B = new Int32Array(m);
  tokenize(input.old, A, strs, map);
  tokenize(input.new, B, strs, map);
  // The common prefix, then the common suffix of what is left.
  let prefix = 0;
  while (prefix < n && prefix < m && A[prefix] === B[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && A[n - 1 - suffix] === B[m - 1 - suffix]) suffix++;
  const aMid = A.subarray(prefix, n - suffix);
  const bMid = B.subarray(prefix, m - suffix);
  const trace = { buf: new Int32Array(4096) };
  let midOps;
  if (aMid.length + bMid.length <= SMALL_SLICE) {
    midOps = myersOps(aMid, bMid, trace).ops;
  } else {
    const cntA = new Int32Array(strs.length);
    const cntB = new Int32Array(strs.length);
    const posB = new Int32Array(strs.length).fill(-1);
    for (let i = 0; i < n; i++) cntA[A[i]]++;
    for (let j = 0; j < m; j++) {
      cntB[B[j]]++;
      posB[B[j]] = j;
    }
    midOps = anchorOps(aMid, bMid, trace, { cntA, cntB, posB }, prefix);
    if (midOps === null) midOps = myersOps(aMid, bMid, trace).ops;
  }
  const ops = new Uint8Array(n + m);
  let w = 0;
  for (let t = 0; t < prefix; t++) ops[w++] = KEEP;
  ops.set(midOps, w);
  w += midOps.length;
  for (let t = 0; t < suffix; t++) ops[w++] = KEEP;
  const ops2 = ops.subarray(0, w);
  // Change runs: each a stretch of deletions and insertions
  // between two kept lines, at old line o and new line p.
  let deleted = 0;
  let inserted = 0;
  const changes = [];
  let o = 0;
  let p = 0;
  let i = 0;
  while (i < ops2.length) {
    const k = ops2[i];
    if (k === KEEP) {
      o++;
      p++;
      i++;
      continue;
    }
    let c = changes[changes.length - 1];
    if (c === undefined || c.o + c.dels !== o || c.p + c.ins !== p) {
      c = { o, p, dels: 0, ins: 0 };
      changes.push(c);
    }
    if (k === DEL) {
      c.dels++;
      o++;
      deleted++;
    } else {
      c.ins++;
      p++;
      inserted++;
    }
    i++;
  }
  // Hunks: change runs at most 2 * CONTEXT kept lines apart share one.
  const hunks = [];
  for (const c of changes) {
    const h = hunks[hunks.length - 1];
    const prev = h && h[h.length - 1];
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 2 * CONTEXT) h.push(c);
    else hunks.push([c]);
  }
  const out = [`makefun-diff/1 old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  for (const h of hunks) {
    const first = h[0];
    const last = h[h.length - 1];
    const oldStart = Math.max(0, first.o - CONTEXT);
    const newStart = first.p - (first.o - oldStart);
    const after = Math.min(CONTEXT, n - (last.o + last.dels));
    const oldEnd = last.o + last.dels + after;
    const newEnd = last.p + last.ins + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (const c of h) {
      for (; at < c.o; at++) {
        const line = strs[A[at]];
        if (line.endsWith('\n')) out.push('=', line);
        else out.push('=', line, '\n%\n');
      }
      for (let t = 0; t < c.dels; t++) {
        const line = strs[A[c.o + t]];
        if (line.endsWith('\n')) out.push('-', line);
        else out.push('-', line, '\n%\n');
      }
      for (let t = 0; t < c.ins; t++) {
        const line = strs[B[c.p + t]];
        if (line.endsWith('\n')) out.push('+', line);
        else out.push('+', line, '\n%\n');
      }
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) {
      const line = strs[A[at]];
      if (line.endsWith('\n')) out.push('=', line);
      else out.push('=', line, '\n%\n');
    }
  }
  return out.join('');
}
