// Undervisited Radar: rank the eligible games most likely to reach 100,000
// visits within 30 days after the snapshot.
//
// The program reads the one snapshot mounted at MAKEFUN_INPUT_DIR (or
// /input), scores every game under 25,000 visits from its 14 daily counts,
// and writes {"ranked": [...]} with at most 10 ids to MAKEFUN_OUTPUT_DIR
// (or /output), using the input file's stem with a .out suffix. It never
// reads stdin, never prints the answer, and is fully deterministic.
//
// Scoring, calibrated on the kit's 12 public practice snapshots:
//  - A steady grower is a game whose log daily visits rise smoothly
//    (least-squares slope well above the platform drift, high R^2) at a
//    level that can plausibly cover the gap to 100,000. Its future is
//    projected with the fitted slope capped, growing for 12 days and
//    then flat, scaled by staying power (favorites share and session
//    length, each relative to the snapshot median).
//  - A single-day spike that fades is rejected twice: the level is
//    capped at three times the median of the last five nonzero days,
//    and a flat-or-falling recent five-day trend shrinks the score.
//  - A brand-new launch (four or fewer nonzero days) is scored only
//    on its level times a modest launch multiplier, and only when its
//    favorites share beats the snapshot median.
//  - Games clearing the bar are ranked by projected coverage of the
//    gap to 100,000. A lone pick is kept only when it clears a much
//    higher bar, so weeks where nothing breaks out answer empty.

import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join, basename } from 'node:path';

const INPUT_DIR = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

const ELIGIBLE_MAX = 25000;
const TARGET = 100000;
const MAX_PICKS = 10;
const COVER_BAR = 0.6;
const SINGLE_BAR = 2.5;
const SLOPE_CAP = 0.2;
const GROWTH_DAYS = 12;
const LAUNCH_DAYS = 4;
const LAUNCH_MULT = 2;
const LAUNCH_DISCOUNT = 0.5;
const RECENT_FLOOR = 0.05;
const RECENT_PENALTY = 0.1;

function median(values) {
  if (values.length === 0) return 0;
  const sorted = values.slice().sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)];
}

function mean(values) {
  if (values.length === 0) return 0;
  let sum = 0;
  for (const v of values) sum += v;
  return sum / values.length;
}

// Least-squares fit of y against x; returns slope, intercept and R^2.
function fitLine(xs, ys) {
  const n = xs.length;
  if (n < 2) return { slope: 0, intercept: n === 1 ? ys[0] : 0, r2: 0 };
  let sx = 0;
  let sy = 0;
  let sxx = 0;
  let sxy = 0;
  let syy = 0;
  for (let i = 0; i < n; i++) {
    sx += xs[i];
    sy += ys[i];
    sxx += xs[i] * xs[i];
    sxy += xs[i] * ys[i];
    syy += ys[i] * ys[i];
  }
  const den = n * sxx - sx * sx;
  if (den === 0) return { slope: 0, intercept: sy / n, r2: 0 };
  const slope = (n * sxy - sx * sy) / den;
  const intercept = (sy - slope * sx) / n;
  const ssTot = syy - (sy * sy) / n;
  let ssRes = 0;
  for (let i = 0; i < n; i++) {
    const r = ys[i] - (intercept + slope * xs[i]);
    ssRes += r * r;
  }
  const r2 = ssTot > 0 ? Math.max(0, 1 - ssRes / ssTot) : 0;
  return { slope, intercept, r2 };
}

function clampRatio(value, lo, hi) {
  if (!isFinite(value)) return 1;
  if (value < lo) return lo;
  if (value > hi) return hi;
  return value;
}

function rankGames(games) {
  const eligible = games.filter((g) => typeof g.visits === 'number' && g.visits < ELIGIBLE_MAX);
  if (eligible.length === 0) return [];

  const dayCount = Math.max(0, ...games.map((g) => (Array.isArray(g.daily_visits) ? g.daily_visits.length : 0)));

  // Platform drift from the established games' daily totals, shrunk when
  // few established games exist so a tiny example cannot skew it.
  const totals = new Array(dayCount).fill(0);
  let established = 0;
  for (const g of games) {
    if (typeof g.visits !== 'number' || g.visits < ELIGIBLE_MAX) continue;
    if (!Array.isArray(g.daily_visits)) continue;
    established++;
    for (let d = 0; d < g.daily_visits.length; d++) totals[d] += g.daily_visits[d];
  }
  const dayIndex = totals.map((_, i) => i);
  const platformSlope = fitLine(dayIndex, totals.map((v) => Math.log(v + 1))).slope;
  const drift = platformSlope * Math.min(1, established / 20);

  const favShares = eligible.map((g) => g.favorites / Math.max(1, g.visits));
  const sessions = eligible.map((g) => g.avg_session_min);
  const medFav = median(favShares);
  const medSess = median(sessions);

  const scored = [];
  for (const g of eligible) {
    const daily = Array.isArray(g.daily_visits) ? g.daily_visits : [];
    const n = daily.length;
    const xs = daily.map((_, i) => i);
    const ys = daily.map((v) => Math.log(v + 1));
    const fit = fitLine(xs, ys);
    const nonzero = daily.filter((v) => v > 0);
    const nz = nonzero.length;
    const last3 = mean(daily.slice(-3));
    const fitLevel = Math.exp(fit.intercept + fit.slope * Math.max(0, n - 1));
    const medLevel = median(nonzero.slice(-5));
    const level = Math.min(fitLevel, last3, 3 * medLevel);
    const fav = g.favorites / Math.max(1, g.visits);
    const quality =
      clampRatio(Math.pow(fav / Math.max(1e-4, medFav), 0.4), 0.7, 1.4) *
      clampRatio(Math.pow(g.avg_session_min / Math.max(1e-4, medSess), 0.4), 0.8, 1.3);
    const gap = TARGET - g.visits;
    let cover = 0;

    if (nz <= LAUNCH_DAYS) {
      if (level > 500 && fav > medFav) {
        cover = ((level * 30 * LAUNCH_MULT * quality) / gap) * LAUNCH_DISCOUNT;
      }
    } else if (nz >= Math.max(4, Math.ceil(0.7 * n)) && fit.slope - drift > 0.03 && fit.r2 > 0.6 && level > 150) {
      const slope = Math.min(SLOPE_CAP, Math.max(0, fit.slope - drift));
      let projected = 0;
      for (let t = 1; t <= 30; t++) {
        projected += level * Math.exp(slope * Math.min(t, GROWTH_DAYS));
      }
      cover = (projected * quality) / gap;
      const recent = fitLine(xs.slice(-5), ys.slice(-5));
      if (recent.slope < RECENT_FLOOR) cover *= RECENT_PENALTY;
    }
    if (!isFinite(cover) || cover < 0) cover = 0;
    scored.push({ id: g.id, cover });
  }

  scored.sort((a, b) => {
    if (b.cover !== a.cover) return b.cover - a.cover;
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });

  let picks = scored.filter((s) => s.cover >= COVER_BAR).slice(0, MAX_PICKS).map((s) => s.id);
  if (picks.length === 1 && scored[0].cover < SINGLE_BAR) picks = [];
  return picks;
}

function main() {
  let ranked = [];
  try {
    const names = readdirSync(INPUT_DIR).filter((name) => name.endsWith('.in')).sort();
    if (names.length > 0) {
      const name = names[0];
      const text = readFileSync(join(INPUT_DIR, name), 'utf8');
      const snapshot = JSON.parse(text);
      const games = Array.isArray(snapshot.games) ? snapshot.games : [];
      ranked = rankGames(games).filter((id) => typeof id === 'string');
      const stem = basename(name, '.in');
      mkdirSync(OUTPUT_DIR, { recursive: true });
      writeFileSync(join(OUTPUT_DIR, `${stem}.out`), `${JSON.stringify({ ranked })}\n`);
      return;
    }
  } catch {
    ranked = [];
  }
  // No readable input: still write an empty answer if an output stem
  // cannot be determined is impossible, so there is nothing to write.
  // (The harness always mounts exactly one .in file.)
}

main();
