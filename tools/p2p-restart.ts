// Real-network check that device sync recovers when one device restarts: pair two isolated browsers, close
// one completely (a PC reboot), open it again with the same stored pairing, and time how long until both
// see each other again. Needs `npm run build && npx vite preview --port 4173` running.
// Usage: npx tsx tools/p2p-restart.ts [rounds] [--slept]
// --slept: before each restart the laptop's relay connections die silently (as after sleep or a network
// change): the sockets still look open but carry nothing, which only a liveness check can notice.
import { chromium, type BrowserContext, type Page } from '@playwright/test';
import { randomBytes } from 'node:crypto';

const BASE = process.env.BASE ?? 'http://localhost:4173/';
const rounds = Number(process.argv.find((a) => /^\d+$/.test(a)) ?? 2);
const slept = process.argv.includes('--slept');

/** Lets a test kill a page's WebSockets silently: `__zombify()` makes every open one swallow traffic both ways. */
const zombieSockets = () => {
  const Real = WebSocket;
  const all: (WebSocket & { dead?: boolean })[] = [];
  (window as unknown as { WebSocket: typeof WebSocket }).WebSocket = class extends Real {
    dead = false;
    constructor(url: string | URL, protocols?: string | string[]) {
      super(url, protocols);
      all.push(this);
      // Registered first, so it runs before the page's own handlers and can hide messages from them.
      super.addEventListener('message', (e) => this.dead && e.stopImmediatePropagation());
    }
    send(data: Parameters<WebSocket['send']>[0]) {
      if (!this.dead) super.send(data);
    }
  };
  (window as unknown as { __zombify: () => number }).__zombify = () => all.filter((s) => s.readyState === 1 && !s.dead && (s.dead = true)).length;
};
const key = randomBytes(16).toString('base64url');
const browser = await chromium.launch();

const watch = (name: string, page: Page) => {
  page.on('pageerror', (e) => console.log(`[${name}] pageerror`, e.message));
  page.on('console', (m) => /trystero|sync/i.test(m.text()) && console.log(`[${name}] ${m.type()}`, m.text().slice(0, 200)));
};

async function open(name: string, state?: Awaited<ReturnType<BrowserContext['storageState']>>) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 }, ...(state ? { storageState: state } : {}) });
  if (!state) await ctx.addInitScript((n) => localStorage.getItem('device-name') || localStorage.setItem('device-name', n), name);
  await ctx.addInitScript(zombieSockets);
  const page = await ctx.newPage();
  watch(name, page);
  if (state) await page.goto(`${BASE}progress`);
  else {
    await page.goto(`${BASE}pair#k=${key}`);
    await page.getByText('Paired', { exact: true }).waitFor({ timeout: 30000 });
    await page.goto(`${BASE}progress`);
  }
  return { ctx, page };
}

const connected = (page: Page, other: string, timeout: number) => page.getByText(`Connected to ${other}`).waitFor({ timeout });

let pc = await open('Test PC');
const laptop = await open('Test Laptop');
let t = Date.now();
await connected(laptop.page, 'Test PC', 90000);
console.log(`first connect: ${Date.now() - t} ms`);

for (let i = 1; i <= rounds; i++) {
  const state = await pc.ctx.storageState();
  if (slept) console.log(`round ${i}: laptop's relay sockets silently dead: ${await laptop.page.evaluate(() => (window as unknown as { __zombify: () => number }).__zombify())}`);
  await pc.ctx.close(); // the PC goes away without saying goodbye
  t = Date.now();
  await laptop.page.getByText('Waiting for your other devices').waitFor({ timeout: 90000 });
  console.log(`round ${i}: laptop noticed the PC was gone after ${Date.now() - t} ms`);
  pc = await open('Test PC', state);
  t = Date.now();
  try {
    await Promise.all([connected(laptop.page, 'Test PC', 180000), connected(pc.page, 'Test Laptop', 180000)]);
    console.log(`round ${i}: reconnected after ${Date.now() - t} ms`);
  } catch {
    console.log(`round ${i}: NOT reconnected after ${Date.now() - t} ms`);
    console.log('  laptop:', (await laptop.page.locator('main').innerText()).split('\n').slice(0, 4).join(' | '));
    console.log('  pc:', (await pc.page.locator('main').innerText()).split('\n').slice(0, 4).join(' | '));
  }
}
await browser.close();
