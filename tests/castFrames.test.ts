// Held-fire cast frames against recordings of the game (dev build of Jan 25 2025, fire held for 120 frames).
// The game logs a cast one frame after the wand fires, so the gaps between casts are compared.
import { beforeAll, describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createLuaHost, loadGun, type LuaHost } from '../tools/extract/lua.ts';
import { WandRuntime } from '../src/features/range/wand.ts';
import { castWand, resetWand } from '../src/sim/protocol.ts';
import type { SimRequest } from '../src/sim/types.ts';

const LUA = join(import.meta.dirname, '../public/game/lua');
let host: LuaHost;
const call = (fn: string, ...args: unknown[]) => host.call(fn, ...args);
beforeAll(async () => {
  host = await createLuaHost((p) => (existsSync(join(LUA, p)) ? readFileSync(join(LUA, p), 'utf8') : undefined));
  await loadGun(host);
});

type Wand = { draw: number; wait: number; reload: number; mana: number; regen: number; deck: string[] };

/** Gaps, in frames, between the casts of a wand held down from frame 20 for 120 frames. */
function gaps(w: Wand) {
  const req: SimRequest = {
    wand: { shuffle: false, spellsPerCast: w.draw, castDelay: w.wait, rechargeTime: w.reload, manaMax: w.mana, manaChargeSpeed: w.regen, capacity: w.deck.length, spread: 0, speedMultiplier: 1 },
    deck: w.deck.map((id) => ({ id, uses: -1 })),
    alwaysCasts: [],
    options: { maxCasts: 1, stopOnReload: true, hp: 100, maxHp: 100, money: 0, frame: 0 },
  };
  const at: number[] = [];
  let n = 0;
  const wand = new WandRuntime({ reset: (q) => resetWand(call, q), cast: (f, m) => castWand(call, f, m, ++n) }, (c) => at.push(c.frame));
  wand.equip(req, 20);
  for (let t = 20; t < 140; t++) wand.tick(t, true);
  return at.slice(1).map((f, i) => f - at[i]!);
}
const gapsOf = (frames: number[]) => frames.slice(1).map((f, i) => f - frames[i]!);

describe('held fire casts on the frames the game does', () => {
  it('a slow spell inside a trigger does not hold the wand (Glue Ball: +30)', () => {
    const game = [21, 30, 39, 48, 57, 66, 75, 84, 93, 102, 111, 120, 129, 138];
    expect(gaps({ draw: 2, wait: 13, reload: 9, mana: 451, regen: 38, deck: ['LIFETIME_DOWN', 'LIGHT_BULLET_TRIGGER', 'GLUE_SHOT'] })).toEqual(gapsOf(game));
  });

  it('nor does a fast one speed it up (Luminous Drill: -35)', () => {
    const game = [21, 46, 112, 137];
    expect(gaps({ draw: 1, wait: 21, reload: 17, mana: 228, regen: 83, deck: ['LIGHT_BULLET_TRIGGER_2', 'HEAVY_BULLET_TRIGGER', 'LUMINOUS_DRILL', 'BOUNCY_ORB', 'CHAIN_BOLT'] })).toEqual(gapsOf(game));
  });

  it('a modifier inside the payload is left out as well (Explosive Projectile: +40)', () => {
    const game = [21, 54, 90, 123];
    expect(gaps({ draw: 1, wait: 18, reload: 36, mana: 232, regen: 89, deck: ['LASER_EMITTER_FOUR', 'LIGHT_BULLET_TRIGGER', 'EXPLOSIVE_PROJECTILE', 'SUMMON_EGG'] })).toEqual(gapsOf(game));
  });
});
