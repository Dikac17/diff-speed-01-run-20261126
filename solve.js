// A faster drop-in for makefun-diff 1.0.0: run(input) returns exactly make.fun's
// own patch of { old, new }, as one JSON string, and does it with far less CPU.
//
// The reference (makefun-diff 1.0.0, derived from jsdiff 9.0.0) finds the edit
// script by keeping, for every (edit depth, diagonal) cell, a whole path object
// with a linked list of run components — one object allocation per cell, plus
// string comparisons along every snake. That is O(D^2) small objects for an
// edit distance D, and the garbage collector pays for all of them.
//
// This module computes the same search, with the same tie-breaks, on flat
// integer arrays instead:
//
//   1. Tokenize both texts into lines (cut after every "\n"; a last line with
//      no "\n" is a line too) and intern every distinct line string to a small
//      integer id. Two lines are equal exactly when their ids are equal, so
//      the hot loop compares integers, never strings.
//   2. Trim the common prefix, then the common suffix, of the id arrays.
//   3. Run Myers's greedy forward search on the middle slices. For each depth
//      d the furthest old position reached on each diagonal k is kept in one
//      Int32Array V[d] (entry j holds diagonal k = 2j - d; NONE means no path
//      reaches that diagonal). The step takes the larger of the deletion's
//      and the insertion's reach — a step is only a candidate when it does
//      not move past either text's end, with no pruning of the edge
//      diagonals, and the deletion wins ties (jsdiff takes the insertion's).
//      After the step the path follows every run of equal lines as far as
//      it goes. The first depth whose path reaches both ends is the edit
//      distance. The slices are padded with sentinels so the snake needs no
//      bounds checks, and the step choice is a branch-light Math.max.
//   4. Walk back through the stored V arrays to rebuild the exact edit
//      script: at each depth the predecessor is recomputed from the same
//      rule, so the walk reproduces the reference's path step for step, and
//      the snake between a step and the next is the run of kept lines.
//   5. Render the patch with make.fun's hunk rules: up to 3 kept lines
//      before and after each change run, runs at most 6 kept lines apart
//      sharing a hunk, deletions listed before insertions, a line that ends
//      its text with no newline written with one and followed by "%", and
//      identical texts answered by the header line alone.
//
// Nothing is cached from one case to the next: every call re-tokenizes and
// re-interns from scratch. The module is dependency-free and deterministic:
// two runs write byte-identical answers.

/** The patch's first word. */
const FORMAT = 'makefun-diff/1';

/** The kept lines a hunk shows before and after each change run. */
const CONTEXT = 3;

/** Run kinds: kept, deleted, inserted. */
const KEEP = 0;
const DELETE = 1;
const INSERT = 2;

/** No path reaches a diagonal. Huge, so it fails every bound check on its own. */
const NONE = 1 << 30;

/**
 * A text's lines, each with its "\n" (the last one without, when the text
 * does not end in one). The empty text has no lines; "\n" has one, an empty
 * line.
 */
function tokenize(text) {
  const parts = text.split('\n');
  const lines = [];
  const last = parts.length - 1;
  for (let i = 0; i < last; i++) lines.push(parts[i] + '\n');
  if (parts[last] !== '') lines.push(parts[last]);
  return lines;
}

/**
 * The runs of the edit script of id arrays a into b: [[kind, count], ...] in
 * order, by the header's rule. a and b are Int32Arrays of interned line ids.
 *
 * The middle slices are copied into padded arrays A and B, each one longer
 * than the slice with a sentinel that can never equal a real id (A[n] = -1,
 * B[m] = -2, distinct from each other and from every id >= 0). The snake
 * loop is then a bare `while (A[nx + 1] === B[ny + 1])` with no bounds
 * checks: it stops at the padding because -1 never equals -2 or a real id.
 *
 * The step choice is branch-light: each candidate is clamped to -2 when it
 * would move past an end (the deletion's `delX < n`, the insertion's
 * `insX - k < m`, where a missing diagonal arrives as the huge NONE and so
 * fails its bound check on its own), and the step takes the larger of the
 * two — the deletion winning ties, because it is the larger-or-equal one
 * and its value is what the forward pass keeps. The backtrack recomputes
 * the same choice explicitly, so it reproduces the reference's path.
 */
function editRuns(a, b) {
  const n = a.length;
  const m = b.length;
  // Padded copies: A[n] = -1 and B[m] = -2 are the snake's stop sentinels.
  const A = new Int32Array(n + 1);
  A.set(a);
  A[n] = -1;
  const B = new Int32Array(m + 1);
  B.set(b);
  B[m] = -2;
  // Vs[d] is the furthest old position per diagonal at depth d (snake
  // included), or NONE. Entry j of Vs[d] is diagonal k = 2j - d.
  const Vs = [];
  let v0 = new Int32Array(1);
  let x = -1;
  let y = -1;
  while (A[x + 1] === B[y + 1]) { x++; y++; }
  v0[0] = x;
  Vs.push(v0);
  let D = 0;
  if (!(x === n - 1 && y === m - 1)) {
    const t = n - m;
    const at = t < 0 ? -t : t;
    let found = false;
    for (let d = 1; !found; d++) {
      const prev = Vs[d - 1];
      const v = new Int32Array(d + 1);
      // Edge j = 0 (k = -d): insertion only, from prev[0].
      {
        const insX = prev[0];
        if (insX + d < m) {
          let nx = insX;
          let ny = nx + d;
          while (A[nx + 1] === B[ny + 1]) { nx++; ny++; }
          v[0] = nx;
        } else v[0] = NONE;
      }
      // Interior diagonals: both candidates, the larger wins (deletion on
      // a tie), -2 standing in for a candidate that may not move.
      for (let j = 1; j < d; j++) {
        const k = (j << 1) - d;
        const delX = prev[j - 1] + 1;
        const insX = prev[j];
        const delVal = delX < n ? delX : -2;
        const insVal = insX - k < m ? insX : -2;
        const nx0 = Math.max(delVal, insVal);
        if (nx0 === -2) { v[j] = NONE; continue; }
        let nx = nx0;
        let ny = nx - k;
        while (A[nx + 1] === B[ny + 1]) { nx++; ny++; }
        v[j] = nx;
      }
      // Edge j = d (k = d): deletion only, from prev[d - 1].
      {
        const delX = prev[d - 1] + 1;
        if (delX < n) {
          let nx = delX;
          let ny = nx - d;
          while (A[nx + 1] === B[ny + 1]) { nx++; ny++; }
          v[d] = nx;
        } else v[d] = NONE;
      }
      Vs.push(v);
      // Only diagonal k = n - m can reach the end, so only it is checked,
      // once per depth, after the whole depth is computed.
      if (d >= at && ((t + d) & 1) === 0) {
        const je = (t + d) >> 1;
        if (v[je] === n - 1) { D = d; found = true; }
      }
    }
  }

  // Walk back from the end through the stored arrays. At each depth the
  // step is recomputed from the same rule, so this reproduces the forward
  // path exactly; the snake between the step and the current point is the
  // run of kept lines.
  const rev = [];
  let d = D;
  let k = n - m;
  let cx = n - 1;
  let cy = m - 1;
  while (d > 0) {
    const prev = Vs[d - 1];
    const j = (k + d) >> 1;
    const rm = j > 0 ? prev[j - 1] : NONE;
    const ad = j < d ? prev[j] : NONE;
    const canRm = rm !== NONE && rm + 1 < n;
    const canAd = ad !== NONE && ad - k < m;
    const byDel = canRm ? rm + 1 : NONE;
    const byIns = canAd ? ad : NONE;
    let sx;
    let del;
    if (canRm && (!canAd || byDel >= byIns)) { sx = byDel; del = true; }
    else if (canAd) { sx = byIns; del = false; }
    else throw new Error('makefun-diff: the backtrack lost the path');
    const keep = cx - sx;
    if (keep > 0) rev.push([KEEP, keep]);
    if (del) {
      rev.push([DELETE, 1]);
      cx = rm;
      cy = rm - (k - 1);
      k = k - 1;
    } else {
      rev.push([INSERT, 1]);
      cx = ad;
      cy = ad - (k + 1);
      k = k + 1;
    }
    d--;
  }
  const keep0 = cx + 1;
  if (keep0 > 0) rev.push([KEEP, keep0]);
  rev.reverse();
  const runs = [];
  for (const [kind, count] of rev) {
    const last = runs[runs.length - 1];
    if (last !== undefined && last[0] === kind) last[1] += count;
    else runs.push([kind, count]);
  }
  return runs;
}

/** A line as the patch writes it: its op, the line, and "%" on a line of its own when it had no newline. */
function written(op, line, out) {
  if (line.endsWith('\n')) { out.push(op, line); }
  else { out.push(op, line, '\n%\n'); }
}

/** make.fun's own patch of input.old into input.new (the header). */
export function run(input) {
  if (input === null || typeof input !== 'object' || typeof input.old !== 'string' || typeof input.new !== 'string') {
    throw new TypeError('makefun-diff: the input is { old, new }, two strings');
  }
  const aLines = tokenize(input.old);
  const bLines = tokenize(input.new);
  const n = aLines.length;
  const m = bLines.length;

  // Intern every distinct line to an id, so the search compares integers.
  const ids = new Map();
  const a = new Int32Array(n);
  const b = new Int32Array(m);
  let nextId = 0;
  for (let i = 0; i < n; i++) {
    const line = aLines[i];
    let id = ids.get(line);
    if (id === undefined) { id = nextId++; ids.set(line, id); }
    a[i] = id;
  }
  for (let i = 0; i < m; i++) {
    const line = bLines[i];
    let id = ids.get(line);
    if (id === undefined) { id = nextId++; ids.set(line, id); }
    b[i] = id;
  }

  // The common prefix, then the common suffix of what is left.
  let prefix = 0;
  while (prefix < n && prefix < m && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && a[n - 1 - suffix] === b[m - 1 - suffix]) suffix++;
  const runs = [];
  if (prefix > 0) runs.push([KEEP, prefix]);
  for (const r of editRuns(a.subarray(prefix, n - suffix), b.subarray(prefix, m - suffix))) runs.push(r);
  if (suffix > 0) runs.push([KEEP, suffix]);

  // The change runs: each a stretch of deletions and insertions between two
  // kept lines, at old line o and new line p.
  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (const [kind, count] of runs) {
    if (kind === KEEP) {
      o += count;
      p += count;
      continue;
    }
    let c = changes[changes.length - 1];
    if (c === undefined || c.o + c.dels !== o || c.p + c.ins !== p) {
      c = { o, p, dels: 0, ins: 0 };
      changes.push(c);
    }
    if (kind === DELETE) {
      c.dels += count;
      o += count;
      deleted += count;
    } else {
      c.ins += count;
      p += count;
      inserted += count;
    }
  }

  // The hunks: change runs at most 2 * CONTEXT kept lines apart share one.
  const hunks = [];
  for (const c of changes) {
    const h = hunks[hunks.length - 1];
    const prev = h !== undefined ? h[h.length - 1] : undefined;
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 2 * CONTEXT) h.push(c);
    else hunks.push([c]);
  }
  const out = [`${FORMAT} old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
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
      for (; at < c.o; at++) written('=', aLines[at], out);
      for (let i = 0; i < c.dels; i++) written('-', aLines[c.o + i], out);
      for (let i = 0; i < c.ins; i++) written('+', bLines[c.p + i], out);
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) written('=', aLines[at], out);
  }
  return out.join('');
}
