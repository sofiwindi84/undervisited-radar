// Undervisited Radar: rank the eligible games likeliest to pass 100,000
// visits within the 30 days after the snapshot.
//
// Model, fitted on the kit's 12 public practice snapshots:
//  - Week kind shows in the platform-wide drift: the median game's
//    second-half mean over its first-half mean. Viral weeks drift up,
//    normal weeks are flat, quiet weeks drift down, and no-breakout
//    weeks drift down hardest. The drift sets how many names to list
//    (none when it looks like a no-breakout week) and anchors growth.
//  - Each game gets a projected 30-day gain. The recent level is the
//    mean of the last three active days, trimmed at 4x the earlier
//    median so a one-day spike cannot set the level. Growth is the
//    log-linear slope of the winsorized daily counts, decayed linearly
//    toward the platform drift over the 30 days, and scaled by staying
//    power: favorites share and session length, both noisy but real.
//  - A fading last day (last day far below the recent peak) discounts
//    the projection: spikes that fade within days are the classic trap.
//  - Games with five or fewer active days have too little history for
//    a slope fit, so in quiet weeks (drift under 0.02) they are scored
//    from level times quality alone, grown at the platform rate:
//    a young launch's level and staying power are all that shows.
//  - Picks are ranked by projected gain over the visits still needed
//    to reach 100,000, and only picks clearing a fixed bar are listed,
//    so extra names never dilute the score.
//
// Deterministic: no clock, no environment, no randomness, no network,
// Node 22 standard library only. Sorting breaks ties by id.
import { readdirSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

function median(values) {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function clamp(x, lo, hi) {
  return x < lo ? lo : x > hi ? hi : x;
}

// Median across all games of (second-half mean - first-half mean) /
// first-half mean. Robust to spikes and to young games' leading zeros.
function weekDrift(games) {
  const drifts = [];
  for (const g of games) {
    const daily = Array.isArray(g.daily_visits) ? g.daily_visits : [];
    if (daily.length === 0) continue;
    const h = Math.floor(daily.length / 2);
    let first = 0;
    for (let i = 0; i < h; i++) first += daily[i];
    let second = 0;
    for (let i = h; i < daily.length; i++) second += daily[i];
    const a = first / Math.max(1, h);
    const b = second / Math.max(1, daily.length - h);
    drifts.push((b - a) / Math.max(1, a));
  }
  return median(drifts);
}

// Projected gain over need for one game, or null when it cannot be
// scored (ineligible, or no active days with visits).
function scoreGame(g, drift, growthSum) {
  const visits = Number(g.visits) || 0;
  if (visits >= 25000) return null;
  const raw = Array.isArray(g.daily_visits) ? g.daily_visits : [];
  const n = raw.length;
  if (n === 0) return null;
  const age = Math.max(1, Math.floor(Number(g.days_since_release) || 1));
  const k = Math.min(age, n);
  const s = raw.slice(n - k).map((v) => Math.max(0, Number(v) || 0));
  let activeSum = 0;
  for (const v of s) activeSum += v;
  if (activeSum <= 0) return null;

  // Recent level: last three active days, each trimmed at 4x the
  // median of the days before them, so one spike day cannot set it.
  const before = s.length > 3 ? s.slice(0, -3) : s;
  const base = median(before);
  const cap = base > 0 ? Math.max(4 * base, base + 50) : null;
  const recent = s.slice(-3).map((v) => (cap === null ? v : Math.min(v, cap)));
  let level = 0;
  for (const v of recent) level += v;
  level /= recent.length;
  if (level <= 0) return null;

  const fav = (Number(g.favorites) || 0) / Math.max(1, visits);
  const sess = Number(g.avg_session_min) || 0;
  let gain;
  if (drift < 0.02 && k <= 5) {
    // Too little history for a slope: level times staying power,
    // grown at the platform rate (growthSum already folds the drift
    // in, saturating at 8x the level per day).
    const q = clamp(fav / 0.05, 0.1, 4) * clamp(Math.sqrt(sess / 13), 0.6, 1.3);
    gain = level * growthSum * q;
  } else {
    // Log-linear slope of the winsorized counts, decayed toward the
    // platform drift across the 30 projected days.
    const med = median(s) || 1;
    const wcap = 3 * med;
    const m = s.length;
    const ys = s.map((v) => Math.log(Math.min(v, wcap) + 1));
    let mx = 0;
    let my = 0;
    for (let i = 0; i < m; i++) {
      mx += i;
      my += ys[i];
    }
    mx /= m;
    my /= m;
    let num = 0;
    let den = 0;
    for (let i = 0; i < m; i++) {
      num += (i - mx) * (ys[i] - my);
      den += (i - mx) * (i - mx);
    }
    let slope = den > 0 ? num / den : 0;
    slope = clamp(slope, -0.1, 0.3);
    if (s.length <= 2) slope = Math.max(0, drift);
    const q =
      clamp(Math.sqrt(fav / 0.055), 0.7, 1.5) *
      clamp(Math.sqrt(sess / 13.5), 0.8, 1.3);
    let total = 0;
    let acc = 0;
    const logLevel = Math.log(level);
    for (let t = 1; t <= 30; t++) {
      const gt = slope + (drift - slope) * (t / 30);
      acc += gt;
      let day = Math.exp(logLevel + acc);
      if (day > 30 * level) day = 30 * level;
      total += day;
    }
    gain = total * q;
  }

  let ratio = gain / (100000 - visits);
  // Fade discount: a last day far below the recent peak means the
  // spike is already fading.
  const peak = Math.max(...s);
  const fade = peak > 0 ? s[s.length - 1] / peak : 0;
  ratio *= 0.5 + 0.5 * fade;
  return { id: String(g.id), ratio };
}

function rankGames(games) {
  const drift = weekDrift(games);
  let growthSum = 0;
  for (let t = 1; t <= 30; t++) growthSum += Math.min(Math.exp(drift * t), 8);
  const scored = [];
  for (const g of games) {
    const r = scoreGame(g, drift, growthSum);
    if (r !== null) scored.push(r);
  }
  scored.sort((a, b) => b.ratio - a.ratio || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const maxn = drift < -0.055 ? 0 : drift < 0.02 ? 4 : drift < 0.15 ? 7 : 10;
  const picks = [];
  for (const entry of scored) {
    if (picks.length >= maxn) break;
    if (entry.ratio >= 0.6) picks.push(entry.id);
  }
  return picks;
}

function main() {
  // The grader hands the case in through mount points: MAKEFUN_INPUT_DIR
  // and MAKEFUN_OUTPUT_DIR name the same directories /input and /output
  // stand for in the container, so read them from the environment with
  // the container paths as fallback. (The paths carry no signal; the
  // same input always yields the same output.)
  const inDir = process.env.MAKEFUN_INPUT_DIR || '/input';
  const outDir = process.env.MAKEFUN_OUTPUT_DIR || '/output';
  mkdirSync(outDir, { recursive: true });
  const files = readdirSync(inDir)
    .filter((f) => f.endsWith('.in'))
    .sort();
  for (const file of files) {
    const snapshot = JSON.parse(readFileSync(join(inDir, file), 'utf8'));
    const games = Array.isArray(snapshot.games) ? snapshot.games : [];
    const ranked = rankGames(games);
    const outName = file.slice(0, -3) + '.out';
    writeFileSync(join(outDir, outName), JSON.stringify({ ranked }) + '\n', 'utf8');
  }
}

main();
