// CNC cut plan for hexagonal disc walls (pure geometry; runs in the browser and in Node for tests).
//
// The finished wall is a rectangle ("option B"): top and bottom at the outer edges of the top and
// bottom rows, sides at the outer edges of the shorter rows (longer rows are trimmed). Inside it:
//   * every wall disc's unwritten centre is cut out (radius centreRadius) and refilled, in 2–4
//     equal sectors cut from donor discs;
//   * every empty area between discs and the rectangle's edges is a filler piece. Where two
//     discs (or a disc and an edge) touch, the piece narrows to a point; points are cut off
//     straight where the piece is tipWidth wide.
// Pieces that do not fit in a donor disc's written ring are halved (equal area) until they do.
// Pieces are packed onto as few donor discs as possible (first fit, largest first), keeping
// `clearance` mm between pieces for the router bit.
//
// All lengths in mm. Wall coordinates: x right, y down, origin at the layout's centre (as in the
// editor). Donor coordinates: origin at the donor disc's centre, y down, picture up = 12 o'clock.
"use strict";

const CutPlan = (() => {
  const R = 60;

  // ---------------------------------------------------------------- the wall rectangle
  function wallRect(discs) {
    const rows = new Map();
    for (const d of discs) {
      const r = rows.get(d.row) || { min: Infinity, max: -Infinity };
      r.min = Math.min(r.min, d.x); r.max = Math.max(r.max, d.x);
      rows.set(d.row, r);
    }
    const spans = [...rows.values()];
    return {
      x0: Math.max(...spans.map((r) => r.min)) - R, x1: Math.min(...spans.map((r) => r.max)) + R,
      y0: Math.min(...discs.map((d) => d.y)) - R, y1: Math.max(...discs.map((d) => d.y)) + R,
    };
  }

  // ---------------------------------------------------------------- implicit shapes
  // A region is { f(x, y) > 0 inside, parts used for culling }. Fields are signed distances
  // (exact or close), so contours interpolate well.
  const rectInside = (rc) => (x, y) => Math.min(x - rc.x0, rc.x1 - x, y - rc.y0, rc.y1 - y);
  const outsideDisc = (d, r) => (x, y) => Math.hypot(x - d.x, y - d.y) - r;
  const insideCircle = (cx, cy, r) => (x, y) => r - Math.hypot(x - cx, y - cy);
  // Outside an oriented box centred at (cx, cy): half-lengths hu along u, hn along n = u rotated 90°.
  function outsideBox(cx, cy, ux, uy, hu, hn) {
    return (x, y) => {
      const dx = x - cx, dy = y - cy;
      const qu = Math.abs(dx * ux + dy * uy) - hu, qn = Math.abs(-dx * uy + dy * ux) - hn;
      return Math.hypot(Math.max(qu, 0), Math.max(qn, 0)) + Math.min(Math.max(qu, qn), 0);
    };
  }
  // Half-plane: positive on the side (x - px, y - py)·(nx, ny) > 0.
  const halfPlane = (px, py, nx, ny) => (x, y) => (x - px) * nx + (y - py) * ny;

  // Straight cuts across the points where the gap between two discs, or a disc and an edge,
  // narrows below tipWidth. Returns boxes to remove (as fields positive outside them).
  function tipCuts(discs, rc, tipWidth) {
    const cuts = [];
    for (let i = 0; i < discs.length; i++) {
      for (let j = i + 1; j < discs.length; j++) {
        const a = discs[i], b = discs[j], dist = Math.hypot(b.x - a.x, b.y - a.y), gap = dist - 2 * R;
        if (gap >= tipWidth || gap < -1e-6) continue;
        const half = R - (tipWidth - gap) / 2;
        const t = Math.sqrt(Math.max(0, R * R - half * half));   // distance from the touch point where the gap = tipWidth
        const nx = (b.x - a.x) / dist, ny = (b.y - a.y) / dist;
        const tx = a.x + nx * (R + gap / 2), ty = a.y + ny * (R + gap / 2);
        cuts.push({ x: tx, y: ty, ux: -ny, uy: nx, hu: t, hn: tipWidth * 2 });
      }
      const d = discs[i];
      for (const [dist, fx, fy, ux, uy] of [
        [d.y - rc.y0, d.x, rc.y0, 1, 0], [rc.y1 - d.y, d.x, rc.y1, 1, 0],
        [d.x - rc.x0, rc.x0, d.y, 0, 1], [rc.x1 - d.x, rc.x1, d.y, 0, 1]]) {
        const gap = dist - R;
        if (gap < -1e-6 || gap >= tipWidth) continue;
        const inner = R + gap - tipWidth;
        const t = Math.sqrt(Math.max(0, R * R - inner * inner));
        cuts.push({ x: fx, y: fy, ux, uy, hu: t, hn: tipWidth * 2 });
      }
    }
    return cuts;
  }

  // ---------------------------------------------------------------- rasters and contours
  // Sample f over a box at step h. Returns { nx, ny, x0, y0, h, v: Float32Array }.
  function sample(f, box, h) {
    const nx = Math.ceil((box.x1 - box.x0) / h) + 1, ny = Math.ceil((box.y1 - box.y0) / h) + 1;
    const v = new Float32Array(nx * ny);
    for (let j = 0; j < ny; j++) {
      const y = box.y0 + j * h;
      for (let i = 0; i < nx; i++) v[j * nx + i] = f(box.x0 + i * h, y);
    }
    return { nx, ny, x0: box.x0, y0: box.y0, h, v };
  }

  // 4-connected islands of v > 0. Returns arrays of cell indices.
  function islands(g, minCells) {
    const seen = new Uint8Array(g.v.length), out = [];
    for (let s = 0; s < g.v.length; s++) {
      if (seen[s] || !(g.v[s] > 0)) continue;
      const cells = [s], stack = [s];
      seen[s] = 1;
      while (stack.length) {
        const c = stack.pop(), i = c % g.nx, j = (c - i) / g.nx;
        for (const [di, dj] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
          const ii = i + di, jj = j + dj;
          if (ii < 0 || jj < 0 || ii >= g.nx || jj >= g.ny) continue;
          const k = jj * g.nx + ii;
          if (!seen[k] && g.v[k] > 0) { seen[k] = 1; stack.push(k); cells.push(k); }
        }
      }
      if (cells.length >= minCells) out.push(cells);
    }
    return out;
  }

  // Marching squares at level 0; returns closed loops (arrays of [x, y]).
  function contours(g) {
    const { nx, ny, v, x0, y0, h } = g, segs = [];
    const at = (i, j) => v[j * nx + i];
    const lerp = (a, b) => a / (a - b);
    for (let j = 0; j < ny - 1; j++) {
      for (let i = 0; i < nx - 1; i++) {
        const a = at(i, j), b = at(i + 1, j), c = at(i + 1, j + 1), d = at(i, j + 1);
        const code = (a > 0 ? 1 : 0) | (b > 0 ? 2 : 0) | (c > 0 ? 4 : 0) | (d > 0 ? 8 : 0);
        if (code === 0 || code === 15) continue;
        const X = x0 + i * h, Y = y0 + j * h;
        const top = [X + lerp(a, b) * h, Y], right = [X + h, Y + lerp(b, c) * h];
        const bottom = [X + lerp(d, c) * h, Y + h], left = [X, Y + lerp(a, d) * h];
        const centre = (a + b + c + d) / 4 > 0;
        // Each segment runs with the inside on its left (y down: counter-clockwise on screen).
        switch (code) {
          case 1: segs.push([left, top]); break;
          case 2: segs.push([top, right]); break;
          case 3: segs.push([left, right]); break;
          case 4: segs.push([right, bottom]); break;
          case 5: if (centre) { segs.push([left, bottom], [right, top]); } else { segs.push([left, top], [right, bottom]); } break;
          case 6: segs.push([top, bottom]); break;
          case 7: segs.push([left, bottom]); break;
          case 8: segs.push([bottom, left]); break;
          case 9: segs.push([bottom, top]); break;
          case 10: if (centre) { segs.push([top, left], [bottom, right]); } else { segs.push([top, right], [bottom, left]); } break;
          case 11: segs.push([bottom, right]); break;
          case 12: segs.push([right, left]); break;
          case 13: segs.push([right, top]); break;
          case 14: segs.push([top, left]); break;
        }
      }
    }
    // Join segments into loops by their shared end points (direction is fixed later by area sign).
    const key = (p) => `${Math.round(p[0] * 1e6)},${Math.round(p[1] * 1e6)}`;
    const ends = new Map();
    segs.forEach((sg, k) => {
      for (const p of sg) { const kk = key(p); const list = ends.get(kk); if (list) list.push(k); else ends.set(kk, [k]); }
    });
    const used = new Uint8Array(segs.length), loops = [];
    for (let k = 0; k < segs.length; k++) {
      if (used[k]) continue;
      used[k] = 1;
      const loop = [segs[k][0], segs[k][1]];
      let tail = segs[k][1];
      for (;;) {
        const next = (ends.get(key(tail)) || []).find((m) => !used[m]);
        if (next === undefined) break;
        used[next] = 1;
        const sg = segs[next], forward = key(sg[0]) === key(tail);
        tail = forward ? sg[1] : sg[0];
        loop.push(tail);
      }
      if (loop.length > 3) { if (key(loop[0]) === key(loop[loop.length - 1])) loop.pop(); loops.push(loop); }
    }
    return loops;
  }

  function simplify(points, tol) {   // Ramer–Douglas–Peucker on a closed loop
    if (points.length < 8) return points;
    const rdp = (pts) => {
      if (pts.length < 3) return pts;
      const [ax, ay] = pts[0], [bx, by] = pts[pts.length - 1], L = Math.hypot(bx - ax, by - ay) || 1e-12;
      let worst = 0, at = 0;
      for (let i = 1; i < pts.length - 1; i++) {
        const d = Math.abs((bx - ax) * (ay - pts[i][1]) - (ax - pts[i][0]) * (by - ay)) / L;
        if (d > worst) { worst = d; at = i; }
      }
      if (worst <= tol) return [pts[0], pts[pts.length - 1]];
      return [...rdp(pts.slice(0, at + 1)).slice(0, -1), ...rdp(pts.slice(at))];
    };
    // Split at the point farthest from the first so both halves are proper polylines.
    let far = 0, fd = 0;
    points.forEach((p, i) => { const d = Math.hypot(p[0] - points[0][0], p[1] - points[0][1]); if (d > fd) { fd = d; far = i; } });
    const a = rdp(points.slice(0, far + 1)), b = rdp([...points.slice(far), points[0]]);
    return [...a.slice(0, -1), ...b.slice(0, -1)];
  }

  function area(poly) {
    let s = 0;
    for (let i = 0; i < poly.length; i++) { const [x1, y1] = poly[i], [x2, y2] = poly[(i + 1) % poly.length]; s += x1 * y2 - x2 * y1; }
    return s / 2;
  }
  function centroid(poly) {
    let a = 0, cx = 0, cy = 0;
    for (let i = 0; i < poly.length; i++) {
      const [x1, y1] = poly[i], [x2, y2] = poly[(i + 1) % poly.length], k = x1 * y2 - x2 * y1;
      a += k; cx += (x1 + x2) * k; cy += (y1 + y2) * k;
    }
    return [cx / (3 * a), cy / (3 * a)];
  }
  function inside(poly, x, y) {
    let c = false;
    for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
      const [xi, yi] = poly[i], [xj, yj] = poly[j];
      if ((yi > y) !== (yj > y) && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) c = !c;
    }
    return c;
  }

  // ---------------------------------------------------------------- pieces
  // Turn a field (restricted to a box) into pieces: one per island, each a simplified outline.
  // `within`: keep only islands whose deepest point lies inside this outline (used when halving).
  function piecesFromField(f, box, opts, info, within) {
    const coarse = sample(f, box, 0.5);
    const out = [];
    for (const cells of islands(coarse, Math.ceil(opts.minArea / 0.25))) {
      let deepest = cells[0];
      for (const c of cells) if (coarse.v[c] > coarse.v[deepest]) deepest = c;
      const si = deepest % coarse.nx, sj = (deepest - si) / coarse.nx;
      const seed = [coarse.x0 + si * 0.5, coarse.y0 + sj * 0.5];
      if (within && !inside(within, seed[0], seed[1])) continue;
      let bx0 = Infinity, by0 = Infinity, bx1 = -Infinity, by1 = -Infinity;
      for (const c of cells) {
        const i = c % coarse.nx, j = (c - i) / coarse.nx;
        bx0 = Math.min(bx0, i); bx1 = Math.max(bx1, i); by0 = Math.min(by0, j); by1 = Math.max(by1, j);
      }
      const fine = sample(f, { x0: coarse.x0 + (bx0 - 2) * 0.5, y0: coarse.y0 + (by0 - 2) * 0.5,
                               x1: coarse.x0 + (bx1 + 2) * 0.5, y1: coarse.y0 + (by1 + 2) * 0.5 }, opts.step);
      const loop = contours(fine).filter((l) => inside(l, seed[0], seed[1]))
        .sort((p, q) => Math.abs(area(q)) - Math.abs(area(p)))[0];
      if (!loop) continue;
      let poly = simplify(loop, opts.tolerance);
      if (area(poly) < 0) poly = poly.reverse();
      out.push({ ...info, poly, area: area(poly), field: f, box });
    }
    return out;
  }

  // Split a piece in two equal areas with a straight cut across its long direction.
  function halve(piece, opts) {
    const [cx, cy] = centroid(piece.poly);
    let sxx = 0, syy = 0, sxy = 0;
    for (const [x, y] of piece.poly) { sxx += (x - cx) ** 2; syy += (y - cy) ** 2; sxy += (x - cx) * (y - cy); }
    const ang = 0.5 * Math.atan2(2 * sxy, sxx - syy), ax = Math.cos(ang), ay = Math.sin(ang);
    // Equal areas: the median of the piece's cells projected on the long axis.
    const g = sample(piece.field, piece.box, 0.25), along = [];
    for (let j = 0; j < g.ny; j++) for (let i = 0; i < g.nx; i++) {
      if (!(g.v[j * g.nx + i] > 0)) continue;
      const x = g.x0 + i * g.h, y = g.y0 + j * g.h;
      if (inside(piece.poly, x, y)) along.push((x - cx) * ax + (y - cy) * ay);
    }
    along.sort((p, q) => p - q);
    const t = along[Math.floor(along.length / 2)] ?? 0, px = cx + ax * t, py = cy + ay * t;
    const parts = [];
    for (const sign of [1, -1]) {
      const hp = halfPlane(px, py, sign * ax, sign * ay), base = piece.field;
      const f = (x, y) => Math.min(base(x, y), hp(x, y));
      for (const part of piecesFromField(f, piece.box, opts, { kind: piece.kind, disc: piece.disc, splitFrom: true }, piece.poly)) {
        part.field = f;
        parts.push(part);
      }
    }
    return parts;
  }

  // ---------------------------------------------------------------- packing
  // Donor grid: 1 mm cells over -60..60. Occupancy holds placed pieces (exact cells); a new piece
  // is tested with its outline grown by `clearance`, so neighbours keep a full bit's width apart.
  const CELL = 1, N = 120, OFF = 60;
  // Cells (as flat [i, j, ...] pairs relative to the centroid's cell) covered by poly grown by `grow` mm.
  // Scanline fill of cell centres, then a disc-shaped dilation from the boundary cells.
  function rasterize(poly, grow) {
    const [cx, cy] = centroid(poly);
    const pts = poly.map(([x, y]) => [x - cx, y - cy]);
    const xs = pts.map((p) => p[0]), ys = pts.map((p) => p[1]);
    const pad = Math.ceil(grow / CELL) + 2;
    const i0 = Math.floor(Math.min(...xs) / CELL) - pad, j0 = Math.floor(Math.min(...ys) / CELL) - pad;
    const w = Math.ceil(Math.max(...xs) / CELL) + pad - i0 + 1, h = Math.ceil(Math.max(...ys) / CELL) + pad - j0 + 1;
    const body = new Uint8Array(w * h);
    for (let j = 0; j < h; j++) {
      const y = (j + j0) * CELL, cross = [];
      for (let k = 0; k < pts.length; k++) {
        const [ax, ay] = pts[k], [bx, by] = pts[(k + 1) % pts.length];
        if ((ay > y) !== (by > y)) cross.push(ax + ((y - ay) * (bx - ax)) / (by - ay));
      }
      cross.sort((p, q) => p - q);
      for (let k = 0; k + 1 < cross.length; k += 2) {
        for (let i = Math.ceil(cross[k] / CELL); i <= Math.floor(cross[k + 1] / CELL); i++) body[(j - 0) * w + (i - i0)] = 1;
      }
    }
    // Thin parts and every outline vertex count too.
    for (const [x, y] of pts) body[(Math.round(y / CELL) - j0) * w + (Math.round(x / CELL) - i0)] = 1;
    const r = Math.ceil(grow / CELL), offsets = [];
    for (let dj = -r; dj <= r; dj++) for (let di = -r; di <= r; di++) if (Math.hypot(di, dj) <= grow / CELL + 0.71) offsets.push(di + dj * w);
    const out = new Uint8Array(w * h);
    for (let j = 1; j < h - 1; j++) for (let i = 1; i < w - 1; i++) {
      const k = j * w + i;
      if (!body[k]) continue;
      out[k] = 1;
      if (body[k - 1] && body[k + 1] && body[k - w] && body[k + w]) continue;    // interior: no need to grow from here
      for (const o of offsets) out[k + o] = 1;
    }
    const cells = [];
    for (let j = 0; j < h; j++) for (let i = 0; i < w; i++) if (out[j * w + i]) cells.push(i + i0, j + j0);
    return cells;
  }
  const rotate = (poly, a) => { const c = Math.cos(a), s = Math.sin(a); return poly.map(([x, y]) => [x * c - y * s, x * s + y * c]); };
  function shuffle(cells, seed) {             // deterministic shuffle of (i, j) pairs: early misses fail fast
    let s = seed >>> 0;
    const n = cells.length / 2;
    for (let k = n - 1; k > 0; k--) {
      s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
      const r = s % (k + 1);
      [cells[2 * k], cells[2 * r]] = [cells[2 * r], cells[2 * k]];
      [cells[2 * k + 1], cells[2 * r + 1]] = [cells[2 * r + 1], cells[2 * k + 1]];
    }
    return cells;
  }

  // `blocked(x, y)` (disc mm) marks extra places a piece may not use, e.g. the kept part of a wall disc.
  function makeDonor(band, blocked) {
    const forbidden = new Uint8Array(N * N);       // 1 where a piece may not lie (outside the written ring)
    for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) {
      const x = i - OFF + 0.5, y = j - OFF + 0.5, r = Math.hypot(x, y);
      forbidden[j * N + i] = r < band.inner + 0.75 || r > band.outer - 0.75 || (blocked && blocked(x, y)) ? 1 : 0;   // keep cell corners inside
    }
    return { occupied: new Uint8Array(N * N), forbidden, placements: [] };
  }

  // Candidate centroid positions: every cell centre in the ring, ordered clockwise from 12 o'clock,
  // outer radius first within each 3° step, so pieces fill the ring in order.
  function positions(band) {
    const list = [];
    for (let j = 0; j < N; j++) for (let i = 0; i < N; i++) {
      const x = i - OFF + 0.5, y = j - OFF + 0.5, r = Math.hypot(x, y);
      if (r < band.inner - 5 || r > band.outer) continue;
      const a = (Math.atan2(x, -y) + 2 * Math.PI) % (2 * Math.PI);
      list.push({ i, j, a, bucket: Math.floor(a / (Math.PI / 60)), key: Math.floor(a / (Math.PI / 60)) * 1000 - r });
    }
    return list.sort((p, q) => p.key - q.key);
  }

  const shapeCache = new WeakMap(), fitsEmptyCache = new WeakMap();
  function shapesFor(piece, opts) {
    if (shapeCache.has(piece.poly)) return shapeCache.get(piece.poly);
    const steps = Math.round(360 / opts.angleStep), out = [];
    for (let k = 0; k < steps; k++) {
      const a = (k * 2 * Math.PI) / steps, poly = rotate(piece.poly, a);
      const [cx, cy] = centroid(poly);
      out.push({ angle: a, outline: poly.map(([x, y]) => [x - cx, y - cy]),
                 body: shuffle(rasterize(poly, 0.75), k * 7919 + 17), grown: shuffle(rasterize(poly, opts.clearance + 0.75), k * 104729 + 3) });
    }
    shapeCache.set(piece.poly, out);
    return out;
  }

  function fits(donor, shape, i, j) {
    const b = shape.body, g = shape.grown;
    for (let k = 0; k < b.length; k += 2) {
      const x = i + b[k], y = j + b[k + 1];
      if (x < 0 || y < 0 || x >= N || y >= N || donor.forbidden[y * N + x]) return false;
    }
    for (let k = 0; k < g.length; k += 2) {
      const x = i + g[k], y = j + g[k + 1];
      if (x >= 0 && y >= 0 && x < N && y < N && donor.occupied[y * N + x]) return false;
    }
    return true;
  }

  // Sweep clockwise from 12 o'clock. Once something fits, look a little further (WINDOW steps of 3°)
  // and keep the placement whose leading edge is least far round the ring, so pieces nest.
  const WINDOW = 4;
  function front(shape, p) {
    const x0 = p.i - OFF + 0.5, y0 = p.j - OFF + 0.5;
    let worst = -Infinity;
    for (const [x, y] of shape.outline) {
      let d = (Math.atan2(x0 + x, -(y0 + y)) + 2 * Math.PI) % (2 * Math.PI) - p.a;
      if (d > Math.PI) d -= 2 * Math.PI; else if (d < -Math.PI) d += 2 * Math.PI;
      if (d > worst) worst = d;
    }
    return p.a + worst;
  }
  function tryPlace(donor, shapes, order) {
    let best = null, stopAt = Infinity;
    for (const p of order) {
      if (p.bucket > stopAt) break;
      if (donor.occupied[p.j * N + p.i]) continue;         // a piece's centroid cell is part of it
      for (const shape of shapes) {
        let score;
        if (best) { score = front(shape, p); if (score >= best.score) continue; }
        if (!fits(donor, shape, p.i, p.j)) continue;
        if (score === undefined) score = front(shape, p);
        if (!best || score < best.score) best = { shape, i: p.i, j: p.j, score };
        if (stopAt === Infinity) stopAt = p.bucket + WINDOW;
      }
    }
    return best;
  }

  function place(donor, piece, hit) {
    const b = hit.shape.body;
    for (let k = 0; k < b.length; k += 2) donor.occupied[(hit.j + b[k + 1]) * N + hit.i + b[k]] = 1;
    const [cx, cy] = centroid(piece.poly);
    const tx = hit.i - OFF + 0.5, ty = hit.j - OFF + 0.5, c = Math.cos(hit.shape.angle), s = Math.sin(hit.shape.angle);
    // donor = R(angle) · (wall - centroid) + (tx, ty)
    donor.placements.push({ piece, angle: hit.shape.angle, wallCentroid: [cx, cy], at: [tx, ty],
      poly: piece.poly.map(([x, y]) => [(x - cx) * c - (y - cy) * s + tx, (x - cx) * s + (y - cy) * c + ty]) });
  }

  // ---------------------------------------------------------------- the whole plan
  function plan(input) {
    const opts = {
      centreRadius: 25, tipWidth: 1.5, maxTipWidth: 4, clearance: 4, centreParts: "auto", angleStep: 12,
      step: 0.15, tolerance: 0.02, minArea: 15, ...input.options,
    };
    const band = { inner: input.band.inner, outer: input.band.outer };
    const progress = typeof opts.onProgress === "function" ? opts.onProgress : () => {};
    delete opts.onProgress;
    const discs = input.discs, rc = wallRect(discs);
    const cuts = tipCuts(discs, rc, opts.tipWidth);
    const inRect = rectInside(rc);

    // Filler regions: inside the rectangle, outside every disc, minus the cut-off points.
    const near = (box, pad, cutList) => ({
      discs: discs.filter((d) => d.x + R > box.x0 - pad && d.x - R < box.x1 + pad && d.y + R > box.y0 - pad && d.y - R < box.y1 + pad),
      cuts: cutList.filter((c) => c.x + c.hu + c.hn > box.x0 - pad && c.x - c.hu - c.hn < box.x1 + pad && c.y + c.hu + c.hn > box.y0 - pad && c.y - c.hu - c.hn < box.y1 + pad),
    });
    const regionField = (box, cutList = cuts) => {
      const n = near(box, 2, cutList);
      const fs = [inRect, ...n.discs.map((d) => outsideDisc(d, R)), ...n.cuts.map((c) => outsideBox(c.x, c.y, c.ux, c.uy, c.hu, c.hn))];
      return (x, y) => { let m = Infinity; for (const f of fs) { const v = f(x, y); if (v < m) m = v; } return m; };
    };
    // Find the gap regions on a coarse grid over the rectangle, then outline each one finely.
    progress("Finding the gaps");
    const whole = { x0: rc.x0, y0: rc.y0, x1: rc.x1, y1: rc.y1 };
    const coarse = sample(regionField(whole), whole, 1);
    const gaps = [];
    for (const cells of islands(coarse, 4)) {
      let i0 = Infinity, j0 = Infinity, i1 = -Infinity, j1 = -Infinity;
      for (const c of cells) { const i = c % coarse.nx, j = (c - i) / coarse.nx; i0 = Math.min(i0, i); i1 = Math.max(i1, i); j0 = Math.min(j0, j); j1 = Math.max(j1, j); }
      const box = { x0: rc.x0 + (i0 - 2), y0: rc.y0 + (j0 - 2), x1: rc.x0 + (i1 + 2), y1: rc.y0 + (j1 + 2) };
      const touchesEdge = box.x0 <= rc.x0 + 1 || box.x1 >= rc.x1 - 1 || box.y0 <= rc.y0 + 1 || box.y1 >= rc.y1 - 1;
      gaps.push(...piecesFromField(regionField(box), box, opts, { kind: touchesEdge ? "edge" : "gap", tip: opts.tipWidth }));
    }

    // Centre fillers: the cut-out circle (inside the rectangle). Whole centres are cut into k equal
    // sectors; centres cut by the rectangle's edge stay one piece and are halved only if needed.
    function centrePieces(k) {
      const out = [], r0 = opts.centreRadius;
      for (const d of discs) {
        const box = { x0: Math.max(rc.x0, d.x - r0) - 1, y0: Math.max(rc.y0, d.y - r0) - 1,
                      x1: Math.min(rc.x1, d.x + r0) + 1, y1: Math.min(rc.y1, d.y + r0) + 1 };
        if (box.x1 - box.x0 < 3 || box.y1 - box.y0 < 3) continue;
        const circle = insideCircle(d.x, d.y, r0);
        const clipped = d.x - r0 < rc.x0 || d.x + r0 > rc.x1 || d.y - r0 < rc.y0 || d.y + r0 > rc.y1;
        if (clipped) {
          out.push(...piecesFromField((x, y) => Math.min(circle(x, y), inRect(x, y)), box, opts, { kind: "centre", disc: d.id }));
          continue;
        }
        const span = (2 * Math.PI) / k;
        for (let s = 0; s < k; s++) {
          // Sector between angles a0 and a1 (screen angles, y down), starting at 12 o'clock.
          const a0 = -Math.PI / 2 + s * span, a1 = a0 + span;
          const h0 = halfPlane(d.x, d.y, -Math.sin(a0), Math.cos(a0)), h1 = halfPlane(d.x, d.y, Math.sin(a1), -Math.cos(a1));
          const wedge = k === 2 ? h0 : (x, y) => Math.min(h0(x, y), h1(x, y));
          out.push(...piecesFromField((x, y) => Math.min(circle(x, y), wedge(x, y)), box, opts, { kind: "centre", disc: d.id }));
        }
      }
      return out;
    }

    const trimmed = new Map();
    function packAll(pieces) {
      // Halve anything that cannot go on an empty donor, then pack largest first.
      // A gap or edge piece that does not fit first gets blunter points (up to maxTipWidth),
      // since a whole piece is a simpler cut than two halves.
      const ready = [], queue = [...pieces], order = positions(band);
      let guard = 0;
      while (queue.length && guard++ < 2000) {
        const p = queue.shift();
        p.shapes = shapesFor(p, opts);
        if (!fitsEmptyCache.has(p.poly)) fitsEmptyCache.set(p.poly, !!tryPlace(makeDonor(band), p.shapes, order));
        if (fitsEmptyCache.get(p.poly)) { ready.push(p); continue; }
        if (p.tip !== undefined && !p.splitFrom && p.tip + 0.5 <= opts.maxTipWidth + 1e-9) {
          const tip = p.tip + 0.5, cutsW = trimmed.get(tip) || tipCuts(discs, rc, tip);
          trimmed.set(tip, cutsW);
          const f = regionField(p.box, cutsW);
          const blunter = piecesFromField(f, p.box, opts, { kind: p.kind, tip }, p.poly);
          if (blunter.length) { queue.unshift(...blunter); continue; }
        }
        if (p.area > opts.minArea * 2) queue.push(...halve(p, opts));
        else throw new Error(`A ${p.kind} piece of ${p.area.toFixed(0)} mm² does not fit a donor disc.`);
      }
      ready.sort((a, b) => b.area - a.area);
      // Wall discs trimmed by the rectangle: their trimmed-off part is burned anyway, so it is
      // used first. Pieces stay a full clearance (plus a cell) away from the wall side of the trim.
      const hosts = discs.filter((d) => d.x - R < rc.x0 || d.x + R > rc.x1 || d.y - R < rc.y0 || d.y + R > rc.y1)
        .filter((d) => !(d.x + R <= rc.x0 || d.x - R >= rc.x1 || d.y + R <= rc.y0 || d.y - R >= rc.y1))
        .filter((d) => d.x > rc.x0 - R + 5 && d.x < rc.x1 + R - 5 && d.y > rc.y0 - R + 5 && d.y < rc.y1 + R - 5);
      const m = opts.clearance + 1;
      const donors = hosts.map((d) => Object.assign(makeDonor(band, (x, y) =>
        x + d.x > rc.x0 - m && x + d.x < rc.x1 + m && y + d.y > rc.y0 - m && y + d.y < rc.y1 + m), { host: d.id }));
      for (const [n, p] of ready.entries()) {
        if (n % 4 === 0) progress(`Packing piece ${n + 1} of ${ready.length}`);
        let hit = null, donor = null;
        for (const d of donors) { hit = tryPlace(d, p.shapes, order); if (hit) { donor = d; break; } }
        if (!hit) { donor = makeDonor(band); donors.push(donor); hit = tryPlace(donor, p.shapes, order); }
        place(donor, p, hit);
      }
      return { pieces: ready, donors: donors.filter((d) => !d.host || d.placements.length) };
    }

    const choices = opts.centreParts === "auto" ? [2, 3, 4] : [Number(opts.centreParts)];
    let best = null;
    for (const k of choices) {
      progress(`Centres in ${k} parts`);
      const result = packAll([...gaps.map((g) => ({ ...g })), ...centrePieces(k)]);
      const extra = (r) => r.donors.filter((d) => !d.host).length;
      if (!best || extra(result) < extra(best)) best = { ...result, centreParts: k };
    }
    best.pieces.forEach((p, n) => { p.id = `P${n + 1}`; });
    for (const p of best.pieces) { delete p.shapes; delete p.field; delete p.box; }
    return {
      rect: rc, cuts, options: opts, band, centreParts: best.centreParts, pieces: best.pieces,
      donors: best.donors.map((d, n, all) => ({
        id: d.host || `D${all.slice(0, n + 1).filter((x) => !x.host).length}`, host: d.host || null,
        placements: d.placements.map((pl) => ({
        piece: pl.piece.id, kind: pl.piece.kind, angle: pl.angle, wallCentroid: pl.wallCentroid, at: pl.at, poly: pl.poly })) })),
    };
  }

  // What each wall disc needs cut: the centre hole and any straight trims to the rectangle.
  function wallCuts(discs, rect, centreRadius) {
    return discs.map((d) => {
      // Each trim: the line (disc coordinates) and `keep`, the unit direction toward the wall's side.
      const trims = [];
      const add = (x0, y0, x1, y1, keep) => trims.push({ line: [[x0 - d.x, y0 - d.y], [x1 - d.x, y1 - d.y]], keep });
      for (const [value, vertical, keep] of [[rect.x0, true, [1, 0]], [rect.x1, true, [-1, 0]], [rect.y0, false, [0, 1]], [rect.y1, false, [0, -1]]]) {
        const dist = vertical ? Math.abs(value - d.x) : Math.abs(value - d.y);
        if (dist >= R - 1e-6) continue;
        const half = Math.sqrt(R * R - dist * dist);
        if (vertical) add(value, d.y - half, value, d.y + half, keep); else add(d.x - half, value, d.x + half, value, keep);
      }
      return { id: d.id, centreRadius, trims };
    });
  }

  return { plan, wallRect, wallCuts, area, centroid, R };
})();

if (typeof module !== "undefined") module.exports = CutPlan;
