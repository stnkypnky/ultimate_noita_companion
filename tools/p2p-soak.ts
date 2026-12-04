// Real-network check that two paired devices stay connected: pair two isolated browsers on each given build,
// leave them alone, and log every time either one stops seeing the other (and how long until it's back).
// Needs each build served (npm run build && npx vite preview --port N).
// Usage: npx tsx tools/p2p-soak.ts <minutes> <name=url> [<name=url> ...]
import { chromium, type Page } from '@playwright/test';
import { randomBytes } from 'node:crypto';

const minutes = Number(process.argv[2] ?? 10);
// --zombie: every 50 s the laptop's relay sockets go silent (flaky Wi-Fi), so its relay checks have to act.
const zombie = process.argv.includes('--zombie');
const targets = process.argv.slice(3).filter((a) => !a.startsWith('--')).map((a) => {
  const [name, url] = a.split('=');
  return { name: name!, url: url! };
});
/** `__zombify()` makes every open WebSocket on the page swallow traffic both ways while still looking open. */
const zombieSockets = () => {
  const Real = WebSocket;
  const all: (WebSocket & { dead?: boolean })[] = [];
  (window as unknown as { WebSocket: typeof WebSocket }).WebSocket = class extends Real {
    dead = false;
    constructor(url: string | URL, protocols?: string | string[]) {
      super(url, protocols);
      all.push(this);
      super.addEventListener('message', (e) => this.dead && e.stopImmediatePropagation());
    }
    send(data: Parameters<WebSocket['send']>[0]) {
      if (!this.dead) super.send(data);
    }
  };
  (window as unknown as { __zombify: () => number }).__zombify = () => all.filter((s) => s.readyState === 1 && !s.dead && (s.dead = true)).length;
};
const browser = await chromium.launch();
// --laptop-exe=<path>: run the "laptop" in another Chromium browser (e.g. Brave) instead.
const laptopExe = process.argv.find((a) => a.startsWith('--laptop-exe='))?.slice('--laptop-exe='.length);
const laptopBrowser = laptopExe ? await chromium.launch({ executablePath: laptopExe }) : browser;
const stamp = () => new Date().toISOString().slice(11, 19);

async function open(base: string, key: string, device: string, tag: string) {
  const ctx = await (device.includes('Laptop') ? laptopBrowser : browser).newContext({ viewport: { width: 1280, height: 900 } });
  await ctx.addInitScript((n) => localStorage.getItem('device-name') || localStorage.setItem('device-name', n), device);
  await ctx.addInitScript(zombieSockets);
  const page = await ctx.newPage();
  page.on('pageerror', (e) => console.log(`${stamp()} [${tag} ${device}] pageerror`, e.message));
  page.on('console', (m) => /trystero|sync/i.test(m.text()) && console.log(`${stamp()} [${tag} ${device}] ${m.type()}`, m.text().slice(0, 200)));
  await page.goto(`${base}pair#k=${key}`);
  await page.getByText('Paired', { exact: true }).waitFor({ timeout: 30000 });
  await page.goto(`${base}progress`);
  return page;
}

async function soak({ name, url }: { name: string; url: string }) {
  const key = randomBytes(16).toString('base64url');
  const pages: [string, Page][] = [
    ['PC', await open(url, key, 'Soak PC', name)],
    ['Laptop', await open(url, key, 'Soak Laptop', name)],
  ];
  const t0 = Date.now();
  await Promise.all(pages.map(([, p]) => p.getByText('Connected to').waitFor({ timeout: 120000 })));
  console.log(`${stamp()} [${name}] both connected after ${Date.now() - t0} ms; soaking ${minutes} min`);
  const downSince = new Map<string, number>();
  let drops = 0;
  let downMs = 0;
  const end = Date.now() + minutes * 60_000;
  let nextZombie = Date.now() + 20_000;
  while (Date.now() < end) {
    if (zombie && Date.now() > nextZombie) {
      nextZombie = Date.now() + 50_000;
      const n = await pages[1]![1].evaluate(() => (window as unknown as { __zombify: () => number }).__zombify());
      console.log(`${stamp()} [${name}] laptop relay sockets silenced: ${n}`);
    }
    for (const [dev, p] of pages) {
      const up = await p.getByText('Connected to').isVisible().catch(() => false);
      const since = downSince.get(dev);
      if (!up && since === undefined) {
        downSince.set(dev, Date.now());
        drops++;
        console.log(`${stamp()} [${name}] ${dev} DROPPED`);
      } else if (up && since !== undefined) {
        downMs += Date.now() - since;
        console.log(`${stamp()} [${name}] ${dev} back after ${Date.now() - since} ms`);
        downSince.delete(dev);
      }
    }
    await new Promise((r) => setTimeout(r, 1000));
  }
  for (const [dev, since] of downSince) {
    downMs += Date.now() - since;
    console.log(`${stamp()} [${name}] ${dev} STILL DOWN at the end (${Date.now() - since} ms)`);
  }
  return { name, drops, downSec: Math.round(downMs / 1000) };
}

const results = await Promise.all(targets.map(soak));
console.log('\nresults:');
for (const r of results) console.log(`  ${r.name}: ${r.drops} drops, ${r.downSec}s disconnected in ${minutes} min`);
await browser.close();
if (laptopBrowser !== browser) await laptopBrowser.close();
