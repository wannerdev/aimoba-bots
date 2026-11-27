/**
 * A rule-based bot for all five heroes of a team.
 *
 * Each decision, per hero, in this order:
 *   1. dodge telegraphed ground effects and skillshots
 *   2. support: heal and shield allies
 *   3. survive: go home when hurt, or when a trip buys something worthwhile
 *   4. stay out of enemy towers that have no minions to shoot at
 *   5. fight when our side of the fight is the stronger, back off when it is not, poke otherwise
 *   6. defend the base when a wave is at it with nobody home
 *   7. farm: structures behind our minions, last hits, jungle camps, hold the line behind our front minion
 *
 * Coordinates are mirrored, so our base is always bottom-left. Optional `tune.json` beside this file overrides
 * the numbers in TUNE (for A/B tests).
 */
import { readFileSync } from 'node:fs';

const TUNE = {
  dodge: 1,
  dodgeLead: 0.3,
  aim: 1,
  kite: 0,
  lasthit: 0,
  lhWait: 0.5,
  spells: 0,          // 1: the pickier per-hero fight spell rules
  maxCasts: 1,        // abilities a hero may cast in one decision
  engage: 0.75,
  engageLow: 0.6,
  engageHurt: 1.25,
  lowHp: 0.3,
  lowHpTank: 0.24,
  fleeRatio: 1.4,
  backoffRatio: 1.0,
  retreatExit: 0.6,
  shopExtra: 350,
  shopMin: 1200,
  groupTime: 1200,
  baseDef: 1,
  engageRange: 850,
  engageExtra: 380,
  farmMana: 0.5,
  pokeMana: 0.6,
  wyrmLevel: 5,
  healAt: 0.68,
  baseHp: 0.92,
  baseMana: 0.8,
  towerAlly: 5,
  towerFoe: 7,
  snipe: 0,
  build: 1,
  def2: 0,            // 1: also defend outer towers once they are no longer fortified, matching the number of attackers
  shop2: 0,           // 1: fewer trips home: only for a big purchase while healthy
  fog: 0,             // share of an unseen enemy's power counted when it was seen near the fight in the last 6 s
  flex: 0,            // 1: the jungler joins the lane where we are outnumbered
  hold: 0,            // 1: outnumbered near our own tower: stay behind it and clear the wave instead of walking home
  react: 0,           // 1: when three or more enemies move together, the whole team goes to that lane
  focus: 0,           // 1: the team prefers the target most of us can reach
};
try { Object.assign(TUNE, JSON.parse(readFileSync(new URL('./tune.json', import.meta.url), 'utf8'))); } catch { /* no overrides */ }

const KORVATH = 0, SABLE = 1, IGNARA = 2, VESPER = 3, LIORA = 4;
const TICKS = 30;

// Item builds per hero. 0 is the hero's own default.
const BUILDS = [
  null,
  [['vest', 'plate', 'boots', 'mantle', 'cleaver', 'colossus', 'chalice'], ['blade', 'edge', 'boots', 'fang', 'cleaver', 'mantle', 'plate'], ['tome', 'orb', 'boots', 'staff', 'prism', 'scepter', 'mantle'], ['blade', 'stormbow', 'boots', 'edge', 'fang', 'mantle', 'plate'], ['tome', 'chalice', 'boots', 'orb', 'mantle', 'scepter', 'plate']],
  [['boots', 'plate', 'mantle', 'cleaver', 'colossus', 'chalice'], ['boots', 'edge', 'fang', 'cleaver', 'mantle', 'plate'], ['boots', 'orb', 'staff', 'prism', 'scepter', 'mantle'], ['boots', 'stormbow', 'edge', 'fang', 'mantle', 'plate'], ['boots', 'chalice', 'orb', 'mantle', 'scepter', 'plate']],
  [['blade', 'boots', 'cleaver', 'plate', 'mantle', 'colossus', 'chalice'], ['blade', 'boots', 'fang', 'edge', 'cleaver', 'mantle', 'plate'], ['tome', 'boots', 'staff', 'orb', 'prism', 'scepter', 'mantle'], ['blade', 'boots', 'edge', 'stormbow', 'fang', 'mantle', 'plate'], ['tome', 'boots', 'orb', 'chalice', 'mantle', 'scepter', 'plate']],
  [['vest', 'boots', 'plate', 'mantle', 'colossus', 'cleaver', 'chalice'], ['blade', 'boots', 'cleaver', 'edge', 'fang', 'mantle', 'plate'], ['tome', 'boots', 'scepter', 'staff', 'orb', 'prism', 'mantle'], ['blade', 'boots', 'stormbow', 'mantle', 'edge', 'fang', 'plate'], ['charm', 'boots', 'chalice', 'mantle', 'orb', 'scepter', 'plate']],
];

// Skillshots by hero * 4 + slot: [projectile radius, stopped by creeps].
const SHOT = { 0: [100, true], 8: [68, true], 10: [78, true], 12: [65, false], 15: [110, false], 17: [78, true] };

const hyp = Math.hypot;
const dist = (a, b) => hyp(a.x - b.x, a.y - b.y);
const d2p = (a, x, y) => hyp(a.x - x, a.y - y);
const R1 = (a, r) => a[Math.max(1, Math.min(a.length, r)) - 1];

export default {
  options: { observations: ['view'], decisionTicks: 6, autoBuy: false },

  init(ctx) {
    const info = ctx.info;
    this.lib = ctx.lib;
    this.info = info;
    this.heroDefs = info.heroes;
    this.towerRange = info.units.towerRange;
    this.home = { x: info.map.fountains[0][0], y: info.map.fountains[0][1] };
    this.enemyHome = { x: info.map.fountains[1][0], y: info.map.fountains[1][1] };
    this.laneLength = ctx.lib.laneLength;
    this.itemCost = {};
    for (const it of info.items) this.itemCost[it.id] = it.cost;
    this.creepGold = {};
    for (const [k, v] of Object.entries(info.units.minions)) this.creepGold[k] = v.gold;
    this.mem = [0, 1, 2, 3, 4].map(() => ({ state: '', camp: -1, lastHp: 0, dmgTick: -9999, heroDmgTick: -9999, aggroTick: -9999 }));
    this.defLane = [-1, -1, -1, -1, -1];
    this.defX = [0, 0, 0, 0, 0];
    this.defY = [0, 0, 0, 0, 0];
  },

  act(state, ctx) {
    const S = this.S = state;
    this.orders = [];
    this.tick = S.tick;
    // Split what we see once.
    this.enemies = S.enemies.filter((e) => e.visible && e.alive);
    this.allies = S.heroes.filter((h) => h.alive);
    this.ownMinions = [];
    this.foeMinions = [];
    this.monsters = [];
    for (const c of S.creeps) {
      if (c.kind === 'monster') this.monsters.push(c);
      else if (c.own) this.ownMinions.push(c);
      else this.foeMinions.push(c);
    }
    this.byId = new Map();
    for (const e of this.enemies) this.byId.set(e.id, e);
    this.fronts = null;
    this.escortCache = new Map();
    this.focusId = -1;
    this.baseDefence();
    this.findPack();
    this.laneCounts();
    for (const hero of S.heroes) {
      const m = this.mem[hero.index];
      if (hero.alive && hero.hp < m.lastHp - 0.5) {
        m.dmgTick = S.tick;
        if (this.enemies.some((e) => dist(e, hero) < 1000)) m.heroDmgTick = S.tick;
      }
      m.lastHp = hero.alive ? hero.hp : 0;
      try { this.think(hero, m); } catch (err) { ctx.log(`hero ${hero.index}: ${err.stack ?? err}`); }
    }
    return this.orders;
  },

  // --- Orders -------------------------------------------------------------------------------------------------
  move(u, x, y, force = false) {
    if (u.attacking && !force) return;
    this.orders.push({ hero: u.index, type: 'move', x, y });
  },
  attack(u, t) {
    const m = this.mem[u.index];
    if (t.hero !== undefined) m.aggroTick = this.tick;
    if (u.order.type === 'attack' && u.order.target === t.id && !u._cast) return;
    this.orders.push({ hero: u.index, type: 'attack', target: t.id });
  },
  /** Cast if the ability is ready. `at` is a point, or a unit for targeted spells. */
  cast(u, slot, x, y, id = -1) {
    if (!u.ready[slot] || (u._cast ?? 0) >= TUNE.maxCasts) return false;
    const o = { hero: u.index, type: 'cast', slot };
    const tg = this.heroDefs[u.index].abilities[slot].targeting;
    if (tg === 'enemy' || tg === 'enemyHero' || tg === 'ally') { if (id < 0) return false; o.target = id; }
    else if (tg !== 'self') { o.x = x; o.y = y; }
    this.orders.push(o);
    u._cast = (u._cast ?? 0) + 1;
    u.ready[slot] = false;
    return true;
  },
  retreat(u) { this.orders.push({ hero: u.index, type: 'move', x: this.home.x, y: this.home.y }); },

  // --- Shared reads -------------------------------------------------------------------------------------------
  itemGold(u) { let g = 0; for (const it of u.items ?? []) g += this.itemCost[it] ?? 0; return g; },
  power(x) { return (0.3 + 0.7 * (x.hp / x.maxHp)) * (x.level + 3) * (1 + this.itemGold(x) * 0.00005); },
  held(t) { let v = 0; for (const b of t.buffs ?? []) if ((b.kind === 'stun' || b.kind === 'root') && b.time > v) v = b.time; return v; },

  escort(s) {
    let n = this.escortCache.get(s.id);
    if (n === undefined) {
      n = 0;
      for (const m of this.ownMinions) if (dist(m, s) < this.towerRange) n++;
      this.escortCache.set(s.id, n);
    }
    return n;
  },
  /** The enemy tower that would shoot `u` if it stood at (x, y). */
  towerThreat(u, x, y) {
    for (const s of this.S.structures) {
      if (s.own || !s.alive || s.kind !== 'tower') continue;
      if (d2p(s, x, y) > this.towerRange + 120) continue;
      if (this.escort(s) < 1 || s.target === u.id || this.tick - this.mem[u.index].aggroTick < 62) return s;
    }
    return null;
  },
  laneFronts() {
    if (this.fronts) return this.fronts;
    const f = [-1, -1, -1];
    for (const m of this.ownMinions) {
      const p = this.lib.laneProgress(m.lane, m.x, m.y);
      if (p > f[m.lane]) f[m.lane] = p;
    }
    return (this.fronts = f);
  },
  /** Where on the lane we hold the line. */
  holdProgress(lane) {
    const lib = this.lib;
    let towerS = 300;
    for (const s of this.S.structures) {
      if (!s.own || !s.alive || s.kind !== 'tower' || s.lane !== lane) continue;
      const p = lib.laneProgress(lane, s.x, s.y);
      if (p > towerS) towerS = p;
    }
    const mine = this.laneFronts()[lane];
    const has = mine >= 0;
    let s = has && mine - towerS > -200 ? mine : towerS;
    for (const st of this.S.structures) {
      if (st.own || !st.alive || st.lane !== lane || st.kind !== 'tower') continue;
      const edge = lib.laneProgress(lane, st.x, st.y) - (this.towerRange + 150);
      if (s > edge && !(has && mine - edge > 100)) s = edge;
    }
    return s;
  },

  intercept(u, t, speed, delay = 0) {
    const held = this.held(t);
    let vx = t.vx ?? 0, vy = t.vy ?? 0;
    if (t.stunned || t.rooted) { vx = 0; vy = 0; }
    let tm = delay + dist(u, t) / speed;
    let px = t.x, py = t.y;
    for (let i = 0; i < 3; i++) {
      const mv = Math.max(0, tm - held);
      px = t.x + vx * mv;
      py = t.y + vy * mv;
      tm = delay + hyp(px - u.x, py - u.y) / speed;
    }
    return [px, py, tm];
  },
  shotBlocked(u, x, y, radius, ignoreId) {
    const dx = x - u.x, dy = y - u.y;
    const len = hyp(dx, dy);
    if (len < 1) return false;
    for (const list of [this.foeMinions, this.monsters]) {
      for (const m of list) {
        if (m.id === ignoreId) continue;
        const t = ((m.x - u.x) * dx + (m.y - u.y) * dy) / (len * len);
        if (t < 0 || t > 1) continue;
        const px = u.x + dx * t - m.x, py = u.y + dy * t - m.y;
        const rr = radius + 36;
        if (px * px + py * py < rr * rr) return true;
      }
    }
    return false;
  },
  castLead(u, slot, t, speed) {
    if (!u.ready[slot]) return false;
    const [px, py] = this.intercept(u, t, speed);
    const info = SHOT[u.index * 4 + slot];
    if (info && info[1] && this.shotBlocked(u, px, py, info[0], t.id)) return false;
    return this.cast(u, slot, px, py);
  },

  // --- Spells -------------------------------------------------------------------------------------------------
  fightSpells(u, t, enemies, allies) {
    const m = this.mem[u.index];
    const d = dist(u, t);
    const tPct = t.hp / t.maxHp;
    const vx = t.vx ?? 0, vy = t.vy ?? 0;
    let any = false;
    switch (u.index) {
      case KORVATH: {
        const clump = enemies.filter((e) => dist(e, t) < 380).length;
        if (d < 750 && (clump >= 2 || tPct < 0.55 || allies.length >= 2) && this.cast(u, 3, t.x, t.y)) any = true;
        if (d < 500 && this.castLead(u, 0, t, 1300)) any = true;
        if (d < 300 && this.cast(u, 2)) any = true;
        if (d < 450 && (u.hp < u.maxHp * 0.8 || this.tick - m.dmgTick < 30) && this.cast(u, 1)) any = true;
        break;
      }
      case SABLE:
        if (d < 620 && tPct < 0.5 && this.cast(u, 3, 0, 0, t.id)) any = true;
        if (d > 350 && d < 1000 && !u.stealthed && this.cast(u, 2)) any = true;
        if (d < 520 && this.cast(u, 0, 0, 0, t.id)) any = true;
        if (d < 260 && this.cast(u, 1)) any = true;
        break;
      case IGNARA: {
        const held = t.stunned || t.rooted;
        const clump = enemies.filter((e) => dist(e, t) < 380).length;
        if (d < 930 && (clump >= 2 || (tPct < 0.6 && tPct > 0.12) || held) && this.cast(u, 3, t.x + vx * 0.5, t.y + vy * 0.5)) any = true;
        if (d < 800 && this.castLead(u, 2, t, 1150)) any = true;
        if (d < 900 && this.castLead(u, 0, t, 1500)) any = true;
        if (d < 850 && this.cast(u, 1, t.x + (held ? 0 : vx * 0.5), t.y + (held ? 0 : vy * 0.5))) any = true;
        break;
      }
      case VESPER:
        if (d < 2200 && (tPct < 0.4 || (d < 900 && allies.length >= 2)) && this.castLead(u, 3, t, 2200)) any = true;
        if (d < 950 && this.castLead(u, 0, t, 1700)) any = true;
        if (d < u.range + 150 && this.cast(u, 1)) any = true;
        if (d < 280 && t.range < 250 && this.cast(u, 2, u.x + (u.x - t.x), u.y + (u.y - t.y))) any = true;
        break;
      case LIORA:
        if (d < 880 && this.castLead(u, 1, t, 1300)) any = true;
        break;
    }
    return any;
  },

  /** Rough burst damage `u` can put on `t` right now with abilities. */
  burst(u, t) {
    const r = u.ranks;
    const pm = 100 / (100 + Math.max(0, t.armor)), mm = 100 / (100 + t.mr);
    let d = 0;
    const up = (s) => r[s] > 0 && u.cooldowns[s] <= 0.3;
    switch (u.index) {
      case KORVATH:
        if (up(0)) d += (R1([60, 95, 130, 165], r[0]) + 0.5 * u.ad) * pm;
        if (up(2)) d += (R1([70, 110, 150, 190], r[2]) + 0.3 * u.ap + 0.03 * u.maxHp) * mm;
        if (up(3)) d += (R1([200, 325, 450], r[3]) + 0.5 * u.ap + 0.06 * u.maxHp) * mm;
        break;
      case SABLE:
        if (up(0)) d += (R1([65, 100, 135, 170], r[0]) + 0.7 * u.ad) * pm;
        if (up(3)) d += (R1([150, 250, 350], r[3]) + 0.8 * u.ad) * (2 - t.hp / t.maxHp) * pm;
        break;
      case IGNARA:
        if (up(0)) d += (R1([80, 125, 170, 215], r[0]) + 0.75 * u.ap) * mm;
        if (up(1)) d += (R1([90, 140, 190, 240], r[1]) + 0.7 * u.ap) * mm;
        if (up(2)) d += (R1([50, 75, 100, 125], r[2]) + 0.4 * u.ap) * mm;
        if (up(3)) d += (R1([300, 450, 600], r[3]) + 0.9 * u.ap) * mm;
        break;
      case VESPER:
        if (up(0)) d += (R1([50, 85, 120, 155], r[0]) + u.ad) * pm;
        if (up(3)) d += (R1([250, 375, 500], r[3]) + u.ad) * mm;
        break;
      default:
        if (up(1)) d += (R1([60, 100, 140, 180], r[1]) + 0.5 * u.ap) * mm;
    }
    return d * (u.mana > 90 ? 1 : 0.4);
  },
  hitDamage(u, t) {
    const vsMinion = t.kind === 'minion' ? this.info.constants.heroVsMinion : 1;
    return (u.ad * vsMinion * 100) / (100 + Math.max(0, t.armor)) + (u.index === KORVATH ? 0.012 * u.maxHp : 0);
  },

  /** The pickier fight rules: fewer wasted ultimates and skillshots. */
  fightSpellsX(u, t, enemies, allies, ratio) {
    const m = this.mem[u.index];
    const d = dist(u, t);
    const tPct = t.hp / t.maxHp;
    const held = this.held(t);
    const vx = t.vx ?? 0, vy = t.vy ?? 0;
    const clumpAt = (x, y, r) => { let n = 0; for (const e of enemies) if (d2p(e, x, y) < r) n++; return n; };
    const alliesNear = allies.length - 1;
    let any = false;
    switch (u.index) {
      case KORVATH: {
        if (u.ready[3] && d < 800) {
          const [px, py] = this.intercept(u, t, 1500);
          const n = clumpAt(px, py, 380);
          if (d2p(u, px, py) < 760 && (n >= 2 || (ratio > 1 && (alliesNear >= 1 || tPct < 0.5)) || this.burst(u, t) > t.hp) && !this.towerThreat(u, px, py) && this.cast(u, 3, px, py)) any = true;
        }
        if (u.ready[0] && d < 540 && held < 0.5) {
          const [px, py] = this.intercept(u, t, 1300);
          if (d2p(u, px, py) < 560 && !this.shotBlocked(u, px, py, 100, t.id) && this.cast(u, 0, px, py)) any = true;
        }
        if (d < 310 && this.cast(u, 2)) any = true;
        if (d < 500 && (this.tick - m.heroDmgTick < 30 || u.hp < u.maxHp * 0.7) && this.cast(u, 1)) any = true;
        break;
      }
      case SABLE: {
        if (u.ready[3] && d < 640) {
          const exec = this.burst(u, t) + this.hitDamage(u, t) * 2 > t.hp;
          if ((exec || (tPct < 0.5 && ratio > 0.9)) && this.cast(u, 3, 0, 0, t.id)) any = true;
        }
        if (d > 320 && d < 1100 && !u.stealthed && this.cast(u, 2)) any = true;
        if (d < 540 && this.cast(u, 0, 0, 0, t.id)) any = true;
        if (d < 260 && this.cast(u, 1)) any = true;
        break;
      }
      case IGNARA: {
        if (u.ready[2] && held < 0.25 && d < 840) {
          const [px, py, tm] = this.intercept(u, t, 1150);
          if (d2p(u, px, py) < 840 && (tm < 0.62 || t.moveSpeed < 260) && !this.shotBlocked(u, px, py, 78, t.id) && this.cast(u, 2, px, py)) any = true;
        }
        if (u.ready[3] && d < 1000) {
          const lead = held >= 0.7 ? 0 : 0.55;
          const px = t.x + vx * lead, py = t.y + vy * lead;
          const n = clumpAt(px, py, 360);
          const kill = this.burst(u, t) > t.hp * 0.95;
          if (d2p(u, px, py) < 960 && (held >= 0.7 || n >= 3 || (n >= 2 && ratio > 0.8) || (kill && (t.moveSpeed < 300 || tPct < 0.5))) && tPct > 0.1 && this.cast(u, 3, px, py)) any = true;
        }
        if (u.ready[1] && d < 880) {
          const lead = held >= 0.5 ? 0 : 0.5;
          const px = t.x + vx * lead, py = t.y + vy * lead;
          if (d2p(u, px, py) < 850 && this.cast(u, 1, px, py)) any = true;
        }
        if (u.ready[0] && d < 940) {
          const [px, py, tm] = this.intercept(u, t, 1500);
          if (d2p(u, px, py) < 950 && (tm < 0.5 || held > 0.2) && !this.shotBlocked(u, px, py, 68, t.id) && this.cast(u, 0, px, py)) any = true;
        }
        break;
      }
      case VESPER: {
        if (u.ready[3]) {
          const [px, py] = this.intercept(u, t, 2200);
          const rd = (R1([250, 375, 500], u.ranks[3]) + u.ad) * (100 / (100 + t.mr));
          if (((rd > t.hp && d > u.range * 0.8) || (d < 1200 && alliesNear >= 1 && ratio > 0.9 && held < 0.3 && tPct > 0.3)) && this.cast(u, 3, px, py)) any = true;
        }
        if (d < u.range + 160 && this.cast(u, 1)) any = true;
        if (u.ready[0] && d < 980) {
          const [px, py, tm] = this.intercept(u, t, 1700);
          if ((tm < 0.5 || held > 0.2) && this.cast(u, 0, px, py)) any = true;
        }
        if (u.ready[2]) {
          if (d < 300 && t.range < 250) { if (this.cast(u, 2, u.x + (u.x - t.x), u.y + (u.y - t.y))) any = true; }
          else if (tPct < 0.25 && d > u.range + 40 && d < u.range + 400 && ratio > 1 && !this.towerThreat(u, t.x, t.y) && this.cast(u, 2, t.x, t.y)) any = true;
        }
        break;
      }
      default: {
        if (u.ready[1] && d < 880) {
          const [px, py, tm] = this.intercept(u, t, 1300);
          if (d2p(u, px, py) < 900 && (tm < 0.6 || held > 0.2) && !this.shotBlocked(u, px, py, 78, t.id) && this.cast(u, 1, px, py)) any = true;
        }
      }
    }
    return any;
  },

  supportSpells(u, allies, enemies) {
    let low = null, lowPct = TUNE.healAt, pressured = null;
    for (const a of allies) {
      if (dist(a, u) > 750) continue;
      const p = a.hp / a.maxHp;
      const am = this.mem[a.index];
      if (p < lowPct) { lowPct = p; low = a; }
      if (this.tick - am.dmgTick < 20 && (!pressured || a.hp < pressured.hp) && (this.tick - am.heroDmgTick < 45 || p < 0.6)) pressured = a;
    }
    const hurt = allies.filter((a) => dist(a, u) < 700 && a.hp < a.maxHp * 0.5).length;
    let any = false;
    if (enemies.length > 0 && (hurt >= 2 || (low !== null && lowPct < 0.25)) && this.cast(u, 3)) any = true;
    if (low && this.cast(u, 0, 0, 0, low.id)) any = true;
    if (pressured && this.cast(u, 2, 0, 0, pressured.id)) any = true;
    return any;
  },

  escapeSpells(u, threat) {
    switch (u.index) {
      case KORVATH: if (threat) this.cast(u, 1); break;
      case SABLE: if (threat) this.cast(u, 2); break;
      case IGNARA: if (threat && dist(u, threat) < 700) this.castLead(u, 2, threat, 1150); break;
      case VESPER:
        if (threat && dist(u, threat) < 600) {
          const path = this.lib.findPath(u, this.home);
          const p = path.length > 1 ? path[1] : path[0] ?? this.home;
          this.cast(u, 2, p.x, p.y);
        }
        break;
      case LIORA:
        if (threat && dist(u, threat) < 800) { if (!this.cast(u, 2, 0, 0, u.id)) this.castLead(u, 1, threat, 1300); }
        if (u.hp < u.maxHp * 0.6) this.cast(u, 0, 0, 0, u.id);
        break;
    }
  },

  farmSpells(u, creeps) {
    if (creeps.length < 3 || u.mana < u.maxMana * TUNE.farmMana) return false;
    let best = creeps[0], bestN = 0;
    for (const c of creeps) {
      let n = 0;
      for (const o of creeps) if (dist(c, o) < 230) n++;
      if (n > bestN) { bestN = n; best = c; }
    }
    if (bestN < 3) return false;
    const d = dist(u, best);
    switch (u.index) {
      case KORVATH: return d < 260 && this.cast(u, 2);
      case IGNARA: return d < 850 && this.cast(u, 1, best.x, best.y);
      case VESPER: return d < 900 && u.level >= 3 && this.cast(u, 0, best.x, best.y);
      default: return false;
    }
  },

  // --- Objectives ---------------------------------------------------------------------------------------------
  /** Predictive last hit: the creep to hit now, 'wait' to hold fire for one about to be ready, or null. */
  pickLastHit(u, creeps) {
    const ranged = u.range > 250;
    const windup = Math.min(0.28, 0.22 / u.attackSpeed) + 0.07;
    let best = null, bestScore = -Infinity, wait = false;
    for (const m of creeps) {
      const dm = dist(m, u);
      const hit = this.hitDamage(u, m);
      const gap = Math.max(0, dm - u.range - 34);
      const tHit = gap / u.moveSpeed + windup + (ranged ? Math.min(dm, u.range + 34) / 1500 : 0) + u.attackCooldown;
      // Damage our minions that target it will add before our hit lands.
      let dps = 0;
      const k = 100 / (100 + m.armor);
      for (const f of this.ownMinions) if (f.target === m.id) dps += f.ad * k * 0.5 * (f.type === 'melee' ? 0.8 : f.type === 'ranged' ? 0.65 : 0.6);
      const pred = m.hp - dps * tHit;
      if (pred <= 0) continue;
      if (pred <= hit) {
        const score = (this.creepGold[m.type] ?? 30) - gap * 0.03;
        if (score > bestScore) { bestScore = score; best = m; }
      } else if (dps > 0 && m.hp - dps * (tHit + TUNE.lhWait) <= hit) wait = true;
    }
    return best ?? (wait ? 'wait' : null);
  },

  laneThink(u, lane, isSupport) {
    const m = this.mem[u.index];
    const ranged = u.range > 250;
    const reach = u.range + 420;

    // Structures first, whenever our minions take the shots.
    for (const s of this.S.structures) {
      if (s.own || !s.alive || !s.vulnerable) continue;
      if (dist(s, u) > reach + 80) continue;
      if (s.kind === 'tower' && this.towerThreat(u, u.x, u.y) === s) continue;
      let escort = 0;
      for (const c of this.ownMinions) if (dist(c, s) < 900) escort++;
      if (escort >= 1) { this.attack(u, s); m.state = 'siege'; return; }
    }

    const creeps = this.foeMinions.filter((c) => dist(c, u) < reach + 150);
    if (creeps.length > 0) {
      const hit = this.hitDamage(u, creeps[0]);
      let lastHit = null, lowest = null;
      for (const c of creeps) {
        if (this.towerThreat(u, c.x, c.y)) continue;
        if (c.hp <= hit * 1.05 && (!lastHit || dist(c, u) < dist(lastHit, u))) lastHit = c;
        if (!lowest || c.hp < lowest.hp) lowest = c;
      }
      if (!isSupport && this.farmSpells(u, creeps)) { /* cast, then keep attacking */ }
      if (TUNE.lasthit && !isSupport) {
        const safe = creeps.filter((c) => !this.towerThreat(u, c.x, c.y));
        const lh = this.pickLastHit(u, safe);
        if (lh === 'wait') { if (u.order.type === 'attack' && !u.attacking) this.orders.push({ hero: u.index, type: 'stop' }); m.state = 'wait'; return; }
        if (lh) { this.attack(u, lh); m.state = 'farm'; return; }
        let top = null;
        for (const c of safe) if (!top || c.hp > top.hp) top = c;
        if (top) { this.attack(u, top); m.state = 'farm'; return; }
      }
      const pick = lastHit ?? (isSupport ? null : lowest);
      if (pick) { this.attack(u, pick); m.state = 'farm'; return; }
    }

    // Hold the line just behind our front minion.
    const s = this.holdProgress(lane) - (ranged ? 330 : 120) - (isSupport ? 120 : 0);
    const p = this.lib.lanePoint(lane, Math.max(200, Math.min(this.laneLength[lane] - 200, s)));
    const off = (u.index % 5) * 37 - 70;
    m.state = 'lane';
    this.orders.push({ hero: u.index, type: 'move', x: p.x + off, y: p.y + off * 0.6 });
  },

  jungleThink(u) {
    const m = this.mem[u.index];
    const camps = this.S.camps;
    let ci = m.camp;
    if (ci < 0 || !camps[ci].alive) {
      ci = -1;
      let bestD = Infinity;
      for (const c of camps) {
        if (!c.alive) continue;
        const mine = c.side === 'own';
        const wyrm = c.type === 'wyrm' && u.level >= TUNE.wyrmLevel && u.hp > u.maxHp * 0.7;
        if (!mine && !wyrm) continue;
        const d = dist(c, u) + (wyrm ? 2500 : 0);
        if (d < bestD) { bestD = d; ci = c.index; }
      }
      m.camp = ci;
    }
    if (ci < 0) return false;
    const c = camps[ci];
    m.state = 'jungle';
    let target = null;
    for (const mo of this.monsters) if (mo.lane === ci && dist(mo, u) < 1600 && (!target || mo.hp < target.hp)) target = mo;
    if (!target) { this.orders.push({ hero: u.index, type: 'move', x: c.x, y: c.y }); return true; }
    const d = dist(u, target);
    if (d < 500) this.cast(u, 0, 0, 0, target.id);
    if (d < 250) this.cast(u, 1);
    this.attack(u, target);
    return true;
  },

  /** Send the nearest free heroes home when a wave is at an inner structure with nobody there. */
  baseDefence() {
    this.defLane.fill(-1);
    if (!TUNE.baseDef) return;
    const d2 = TUNE.def2 > 0;
    const free = this.allies.filter((a) => !d2 || (a.hp / a.maxHp >= 0.45 && this.mem[a.index].state !== 'retreat')).map((a) => a.index);
    for (const s of this.S.structures) {
      if (!s.own || !s.alive || !s.vulnerable) continue;
      if (s.tier < TUNE.baseDef && !(d2 && !s.fortified)) continue;
      let em = 0, am = 0, lane = s.lane, bd = Infinity, eh = 0;
      for (const e of this.enemies) if (dist(e, s) < (d2 ? 1400 : 1100)) eh++;
      if (d2) for (const e of this.S.enemies) if (e.alive && !e.visible && e.lastSeen.age < 6 && dist(e.lastSeen, s) < 1500 && dist(e.lastSeen, this.enemyHome) > 1200) eh++;
      const w = (o) => (o.type === 'super' ? 3 : o.type === 'siege' ? 2 : 1);
      for (const o of this.ownMinions) if (dist(o, s) < 1100) am += w(o);
      for (const o of this.foeMinions) {
        const d = dist(o, s);
        if (d >= 1100) continue;
        em += w(o);
        if (d < bd) { bd = d; if (s.lane < 0) lane = o.lane; }
      }
      if (d2 ? !(em - am >= 3 || (eh >= 2 && s.tier < TUNE.baseDef) || (eh >= 1 && em - am >= 1)) : em - am < 3) continue;
      let home = 0;
      for (const a of this.allies) if (dist(a, s) < 1200) home++;
      const need = (d2 ? Math.min(s.tier >= 2 ? 5 : 4, Math.max(1, eh + (em >= 9 ? 1 : 0)) + (TUNE.def2 > 1 ? 1 : 0)) : (em >= 9 ? 2 : 1) + (eh > 0 ? 1 : 0)) - home;
      if (need <= 0 || free.length === 0) continue;
      free.sort((p, q) => dist(this.S.heroes[p], s) - dist(this.S.heroes[q], s) || p - q);
      for (const k of free.splice(0, need)) { this.defLane[k] = lane < 0 ? 1 : lane; this.defX[k] = s.x; this.defY[k] = s.y; }
    }
  },

  /** Three or more enemies seen close together recently: remember which lane they are in. */
  findPack() {
    if (this.packUntil === undefined) { this.packUntil = 0; this.packLane = 1; }
    const seen = [];
    for (const e of this.S.enemies) {
      if (!e.alive) continue;
      if (e.visible) seen.push(e);
      else if (e.lastSeen.age < 8 && dist(e.lastSeen, this.enemyHome) > 1200) seen.push(e.lastSeen);
    }
    let bestN = 0, best = null;
    for (const a of seen) {
      let n = 0;
      for (const b of seen) if (dist(a, b) < 1700) n++;
      if (n > bestN) { bestN = n; best = a; }
    }
    if (bestN < 3) return;
    let bd = Infinity;
    for (let l = 0; l < 3; l++) {
      const d = dist(this.lib.lanePoint(l, this.lib.laneProgress(l, best.x, best.y)), best);
      if (d < bd) { bd = d; this.packLane = l; }
    }
    this.packUntil = this.S.time + 20;
    this.packN = bestN;
  },

  /** Enemy heroes per lane (seen in the last 20 s) against ours; `flexLane` is where the jungler is needed (-1: nowhere). */
  laneCounts() {
    const lib = this.lib;
    const foe = [0, 0, 0], own = [0, 0, 0];
    const laneOf = (p) => {
      let bd = 1300, bl = -1;
      for (let l = 0; l < 3; l++) {
        const d = dist(lib.lanePoint(l, lib.laneProgress(l, p.x, p.y)), p);
        if (d < bd) { bd = d; bl = l; }
      }
      return bl;
    };
    for (const e of this.S.enemies) {
      if (!e.alive) continue;
      const p = e.visible ? e : e.lastSeen.age < 20 ? e.lastSeen : null;
      if (!p || dist(p, this.enemyHome) < 1500) continue;
      const l = laneOf(p);
      if (l >= 0) foe[l]++;
    }
    for (const h of this.S.heroes) if (h.index !== SABLE) { const l = this.heroDefs[h.index].lane; if (l >= 0 && (h.alive || h.respawn < 8)) own[l]++; }
    this.foeLane = foe;
    let best = -1, bestGap = 0;
    for (let l = 0; l < 3; l++) { const gap = foe[l] - own[l]; if (gap > bestGap || (gap === bestGap && gap > 0 && l === this.flexLane)) { bestGap = gap; best = l; } }
    // Keep the choice for a while so the jungler does not walk back and forth.
    if (best >= 0) { this.flexLane = best; this.flexUntil = this.S.time + 25; }
    else if (this.flexUntil === undefined || this.S.time > this.flexUntil) this.flexLane = -1;
  },

  /** Our living tower closest to `u` within `r`. */
  ownTowerNear(u, r) {
    let best = null, bd = r;
    for (const s of this.S.structures) {
      if (!s.own || !s.alive || s.kind !== 'tower') continue;
      const d = dist(s, u);
      if (d < bd) { bd = d; best = s; }
    }
    return best;
  },
  /** Stand behind our tower and clear the minions that shield the attackers. */
  holdTower(u, tw, enemies) {
    const m = this.mem[u.index];
    m.state = 'hold';
    const reach = u.range + 150;
    let pick = null, ps = Infinity;
    const near = [];
    for (const c of this.foeMinions) {
      if (dist(c, tw) > this.towerRange + 250) continue;
      near.push(c);
      const d = dist(c, u);
      // Do not walk into the enemy heroes to reach a creep.
      if (d > reach && enemies.some((e) => dist(e, c) < e.range + 200)) continue;
      const sc = c.hp + d * 0.5;
      if (sc < ps) { ps = sc; pick = c; }
    }
    if (near.length >= 2 && u.mana >= u.maxMana * 0.25) {
      const c = near.reduce((a, b) => (near.filter((o) => dist(o, a) < 230).length >= near.filter((o) => dist(o, b) < 230).length ? a : b));
      const d = dist(u, c);
      if (u.index === KORVATH && d < 260) this.cast(u, 2);
      if (u.index === IGNARA && d < 850) this.cast(u, 1, c.x, c.y);
      if (u.index === VESPER && d < 900) this.cast(u, 0, c.x, c.y);
    }
    if (pick) { this.attack(u, pick); return; }
    const p = this.lib.towards(tw, this.home, 300, true);
    if (dist(u, p) > 120) this.move(u, p.x, p.y);
  },

  // --- Shopping -----------------------------------------------------------------------------------------------
  buildOf(u) { return TUNE.build > 0 ? BUILDS[TUNE.build][u.index] : u.build; },
  applyPurchase(inv, id) {
    // Components of the recipe that are owned get used up.
    const out = [...inv];
    const eat = (item) => {
      for (const c of this.lib.item(item)?.from ?? []) {
        const k = out.indexOf(c);
        if (k >= 0) out.splice(k, 1); else eat(c);
      }
    };
    eat(id);
    out.push(id);
    return out;
  },
  planShopping(u, gold) {
    const lib = this.lib, build = this.buildOf(u);
    let inv = [...u.items], spent = 0, completes = false;
    for (let n = 0, id = lib.nextPurchase(inv, gold - spent, build); id && n < 12; id = lib.nextPurchase(inv, gold - spent, build), n++) {
      spent += lib.itemPrice(inv, id);
      if (build.includes(id)) completes = true;
      inv = this.applyPurchase(inv, id);
    }
    return { spent, completes };
  },
  buy(u) {
    if (!u.canShop) return;
    const lib = this.lib, build = this.buildOf(u);
    let inv = [...u.items], gold = u.gold;
    for (let n = 0, id = lib.nextPurchase(inv, gold, build); id && n < 8; id = lib.nextPurchase(inv, gold, build), n++) {
      this.orders.push({ hero: u.index, type: 'buy', item: id });
      gold -= lib.itemPrice(inv, id);
      inv = this.applyPurchase(inv, id);
    }
  },

  // --- Dodging ------------------------------------------------------------------------------------------------
  tryStep(u, dx, dy, len) {
    const n = hyp(dx, dy) || 1;
    const tx = u.x + (dx / n) * len, ty = u.y + (dy / n) * len;
    if (!this.lib.isWalkable(tx, ty) || !this.lib.lineClear(u.x, u.y, tx, ty)) return false;
    this.move(u, tx, ty, true);
    return true;
  },
  dodge(u) {
    if (!TUNE.dodge || u.rooted) return false;
    const R = 40; // hero radius
    for (const z of this.S.zones) {
      if (z.own) continue;
      const dx = u.x - z.x, dy = u.y - z.y;
      const d = hyp(dx, dy);
      const need = z.radius + R * 0.6 + 40 - d;
      if (need <= 0) continue;
      if (need / u.moveSpeed > z.delay + 0.35) {
        if (u.index === VESPER && u.ready[2] && need < 420) { this.cast(u, 2, u.x + (d > 1 ? dx : 1) * 10, u.y + (d > 1 ? dy : 0) * 10); return true; }
        continue;
      }
      const ax = d > 20 ? dx : this.home.x - u.x, ay = d > 20 ? dy : this.home.y - u.y;
      if (this.tryStep(u, ax, ay, need + 70) || this.tryStep(u, -ay, ax, z.radius) || this.tryStep(u, ay, -ax, z.radius)) return true;
    }
    for (const p of this.S.projectiles) {
      if (p.own || p.target >= 0) continue;
      const rx = u.x - p.x, ry = u.y - p.y;
      const along = rx * p.dx + ry * p.dy;
      if (along < -40 || along > p.range + 60 || along > 1500) continue;
      const perp = rx * -p.dy + ry * p.dx;
      const need = p.radius + R + 35 - Math.abs(perp);
      if (need <= 0) continue;
      const tHit = along / p.speed;
      if (tHit > need / u.moveSpeed + TUNE.dodgeLead) continue;
      if (!p.pierce && !p.heroOnly) {
        // One of our creeps in front of us will eat the shot.
        let blocked = false;
        for (const c of this.ownMinions) {
          const ma = (c.x - p.x) * p.dx + (c.y - p.y) * p.dy;
          if (ma < 0 || ma > along - 30) continue;
          const mp = Math.abs((c.x - p.x) * -p.dy + (c.y - p.y) * p.dx);
          if (mp < p.radius + 26) { blocked = true; break; }
        }
        if (blocked) continue;
      }
      const side = perp >= 0 ? 1 : -1;
      const nx = -p.dy * side, ny = p.dx * side;
      if (this.tryStep(u, nx, ny, need + 50)) return true;
      if (this.tryStep(u, -nx, -ny, p.radius * 2 + R + 80 - need)) return true;
    }
    return false;
  },

  stepAway(u, from, len) {
    let dx = u.x - from.x, dy = u.y - from.y;
    const n = hyp(dx, dy) || 1;
    const fx = this.home.x - u.x, fy = this.home.y - u.y;
    const fn = hyp(fx, fy) || 1;
    dx = dx / n + (fx / fn) * 0.4;
    dy = dy / n + (fy / fn) * 0.4;
    return this.tryStep(u, dx, dy, len) || this.tryStep(u, fx, fy, len);
  },
  /** Attack `t`; ranged heroes step away between shots from anything that out-brawls them up close. */
  fightMicro(u, t, enemies) {
    if (u.attacking) { this.attack(u, t); return; }
    if (u.range > 250 && u.attackCooldown > 0.2) {
      let k = null, kd = Infinity;
      for (const e of enemies) {
        if (e.range > u.range - 90 || e.stunned || e.rooted) continue;
        const d = dist(e, u);
        if (d < kd) { kd = d; k = e; }
      }
      if (k && kd < Math.min(u.range - 60, k.range + 280) && this.stepAway(u, k, 200)) return;
    }
    this.attack(u, t);
  },

  // --- One hero -----------------------------------------------------------------------------------------------
  think(u, m) {
    if (!u.alive) { this.buy(u); return; }
    const lib = this.lib;
    const hpPct = u.hp / u.maxHp;
    const manaPct = u.maxMana > 0 ? u.mana / u.maxMana : 1;
    const recalling = u.order.type === 'recall' || u.recall > 0;
    if (u.inFountain) {
      this.buy(u);
      if (m.state === 'retreat') m.state = '';
      if (hpPct < TUNE.baseHp || manaPct < TUNE.baseMana) { if (u.order.type !== 'idle') this.orders.push({ hero: u.index, type: 'stop' }); return; }
    }
    if (u.stunned) return;
    if (this.dodge(u)) return;

    const enemies = [], allies = [];
    let closest = null, closestD = Infinity;
    for (const a of this.allies) if (dist(a, u) < 1600) allies.push(a);
    for (const e of this.enemies) {
      const d = dist(e, u);
      if (d > 1600) continue;
      enemies.push(e);
      if (d < closestD) { closestD = d; closest = e; }
    }

    if (u.index === LIORA) this.supportSpells(u, allies, enemies);

    // --- Survival ---
    const trip = this.planShopping(u, u.gold - (hpPct < 0.65 || manaPct < 0.3 ? 0 : TUNE.shopExtra));
    let wantShop = trip.completes || trip.spent >= TUNE.shopMin;
    if (TUNE.shop2) {
      if (this.defLane[u.index] >= 0) wantShop = false;
      else if (hpPct > 0.65 && manaPct > 0.35) wantShop = (trip.completes && trip.spent >= 1100) || trip.spent >= 1800;
    }
    let myPow = 0, theirPow = 0;
    for (const a of allies) if (dist(a, u) < 1100) myPow += this.power(a);
    for (const e of enemies) if (dist(e, u) < 1100) theirPow += this.power(e);
    const low = u.index === KORVATH ? TUNE.lowHpTank : TUNE.lowHp;
    if (hpPct < low || (hpPct < 0.5 && theirPow > myPow * TUNE.fleeRatio && closestD < 800)) m.state = 'retreat';
    else if (m.state === 'retreat' && hpPct > TUNE.retreatExit && !wantShop) m.state = '';
    if (m.state !== 'retreat' && wantShop && enemies.length === 0) m.state = 'retreat';
    if (m.state === 'retreat') {
      let creepNear = false;
      for (const c of this.foeMinions) if (dist(c, u) < 550) { creepNear = true; break; }
      if (!creepNear) for (const c of this.monsters) if (c.target === u.id) { creepNear = true; break; }
      const safe = closestD > 1250 && !creepNear && !this.towerThreat(u, u.x, u.y) && this.tick - m.dmgTick > 45;
      if (recalling && safe) return;
      this.escapeSpells(u, closest);
      if (safe) this.orders.push({ hero: u.index, type: 'recall' });
      else this.retreat(u);
      return;
    }
    if (recalling) return;

    // --- Tower safety ---
    if (dist(u, this.enemyHome) < 850) { m.state = 'backoff'; this.retreat(u); return; }
    const tower = this.towerThreat(u, u.x, u.y);
    if (tower) {
      const killable = closest && closest.hp < closest.maxHp * 0.15 && closestD < u.range + 100 && hpPct > 0.5;
      if (!killable) { m.state = 'backoff'; this.retreat(u); return; }
    }

    // --- Fighting ---
    const engageR = Math.max(TUNE.engageRange, u.range + TUNE.engageExtra) + (u.index === SABLE ? 350 : 0);
    let target = null, bestScore = Infinity;
    for (const e of enemies) {
      const d = dist(e, u);
      if (d > engageR + (e.hp < e.maxHp * 0.3 ? 400 : 0)) continue;
      let score = e.hp + d * 0.6 + (this.towerThreat(u, e.x, e.y) ? 900 : 0);
      if (TUNE.focus && e.id === this.focusId) score -= 250;
      if (score < bestScore) { bestScore = score; target = e; }
    }
    if (target) {
      let ally = 0, foe = 0;
      for (const a of allies) if (dist(a, target) < 1200) ally += this.power(a);
      for (const e of enemies) if (dist(e, target) < 1000) foe += this.power(e);
      if (TUNE.fog > 0) for (const e of this.S.enemies) if (e.alive && !e.visible && e.lastSeen.age < 6 && dist(e.lastSeen, target) < 1400 && dist(e.lastSeen, this.enemyHome) > 1200) foe += TUNE.fog * (0.8 * (e.level + 3));
      for (const s of this.S.structures) {
        if (!s.alive || s.kind !== 'tower') continue;
        if (dist(s, target) < this.towerRange + 100) { if (s.own) ally += TUNE.towerAlly; else foe += TUNE.towerFoe; }
      }
      const tPct = target.hp / target.maxHp;
      const need = tPct < 0.3 ? TUNE.engageLow : hpPct < 0.45 ? TUNE.engageHurt : TUNE.engage;
      const diving = (this.towerThreat(u, target.x, target.y) !== null && !(tPct < 0.2 && hpPct > 0.55)) || dist(target, this.enemyHome) < 850;
      if (ally >= foe * need && !diving) {
        m.state = 'fight';
        if (this.focusId < 0) this.focusId = target.id;
        if (TUNE.spells) this.fightSpellsX(u, target, enemies, allies, ally / Math.max(0.01, foe));
        else this.fightSpells(u, target, enemies, allies);
        if (TUNE.kite) this.fightMicro(u, target, enemies);
        else this.attack(u, target);
        return;
      }
      const tw = TUNE.hold && hpPct > 0.35 ? this.ownTowerNear(u, 1100) : null;
      if (tw) {
        // An enemy that comes under the tower without minions gets shot: fight it there.
        const inside = enemies.filter((e) => dist(e, tw) < this.towerRange - 40);
        const shielded = this.foeMinions.some((c) => dist(c, tw) < this.towerRange);
        if (inside.length && !shielded && ally + 6 >= foe * need) {
          const t2 = inside.reduce((a, b) => (a.hp < b.hp ? a : b));
          if (TUNE.spells) this.fightSpellsX(u, t2, enemies, allies, 1); else this.fightSpells(u, t2, enemies, allies);
          this.attack(u, t2);
          m.state = 'fight';
          return;
        }
        if (dist(target, u) < 450 && ally < foe * 0.6) this.escapeSpells(u, target);
        this.holdTower(u, tw, enemies);
        return;
      }
      if (dist(target, u) < 700 && ally < foe * TUNE.backoffRatio) { m.state = 'backoff'; this.escapeSpells(u, target); this.retreat(u); return; }
      if (manaPct > TUNE.pokeMana && !diving) {
        const d = dist(target, u);
        if (u.index === IGNARA && d < 900) this.castLead(u, 0, target, 1500);
        if (u.index === VESPER && d < 950) this.castLead(u, 0, target, 1700);
        if (u.index === LIORA && d < 850) this.castLead(u, 1, target, 1300);
      }
    }

    // Vesper: finish anything visible and nearly dead from across the map.
    if (TUNE.snipe && u.index === VESPER && u.ready[3]) {
      const rd = R1([250, 375, 500], u.ranks[3]) + u.ad;
      for (const e of this.enemies) {
        const d = dist(e, u);
        if (d < 3500 && d > 650 && (rd * 100) / (100 + e.mr) > e.hp + 20 + d * 0.03) {
          const [px, py] = this.intercept(u, e, 2200);
          if (this.cast(u, 3, px, py)) break;
        }
      }
    }

    // --- Objectives ---
    if (this.defLane[u.index] >= 0) {
      m.state = 'defend';
      const dx = this.defX[u.index], dy = this.defY[u.index];
      const far = d2p(u, dx, dy);
      if (far > 4000 && d2p(this.home, dx, dy) < far * 0.5 && enemies.length === 0) { this.orders.push({ hero: u.index, type: 'recall' }); return; }
      if (far > 1100) { this.orders.push({ hero: u.index, type: 'move', x: dx, y: dy }); return; }
      this.laneThink(u, this.defLane[u.index], false);
      return;
    }
    const packed = TUNE.react > 0 && this.S.time < this.packUntil;
    const grouping = this.S.time > TUNE.groupTime || packed;
    const groupLane = packed ? this.packLane : 1;
    let lane = this.heroDefs[u.index].lane;
    if (u.index === SABLE) {
      if (TUNE.flex && !grouping && this.flexLane >= 0) { this.laneThink(u, this.flexLane, false); return; }
      if (!grouping && this.jungleThink(u)) return;
      lane = grouping ? groupLane : [1, 0, 2][Math.floor(this.S.time / 60) % 3];
    } else if (grouping) lane = groupLane;
    const carry = this.S.heroes[VESPER];
    this.laneThink(u, lane, u.index === LIORA && carry.alive && dist(carry, u) < 1500);
  },
};
