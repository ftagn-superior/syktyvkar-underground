import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:net';
import { once } from 'node:events';
import type { Page, Browser } from 'playwright';
import type { WebSocketClient } from '@colyseus/ws-transport';
import { Client } from '@colyseus/sdk';
import type { WorldInfo, VoiceMessage, VoiceRequest } from '../packages/contracts/src/index.js';
import { WorldState } from '../packages/protocol/src/index.js';
import { readVoiceConfig } from '../apps/server/src/voice/config.js';
import {
  createAccountFixture,
  loginAccount,
  responseCookie,
  setAccountAdmin,
} from './helpers/account-fixture.js';
import { createGameServer } from './helpers/game-server.js';
import { prepareSdk } from './helpers/prepare.js';
import { hudClick, openChat } from './helpers/hud.js';
import {
  wait,
  until,
  makeTone,
  launchVoiceBrowser,
  participant,
  enter,
  playing,
  voice,
  micCalls,
  pageErrors,
  sid,
  mode,
  command,
  volume,
} from './helpers/voice-browser.js';

if (!process.env.SU_TEST_DATABASE_URL)
  throw Error('Run pnpm test:voice:browser against a disposable database');
const fixture = await createAccountFixture(process.env.SU_TEST_DATABASE_URL);
const temp = await mkdtemp(join(tmpdir(), 'su-game-voice-'));
const tone = join(temp, 'voice-tone.wav'),
  engine = process.env.SU_VOICE_TEST_BROWSER ?? 'chromium';
const browsers: Browser[] = [];
let app: Awaited<ReturnType<typeof createGameServer>> | undefined;
const missed: string[] = [];
function metric(label: string, value: number, limit: number) {
  console.log(`${label}: ${value.toFixed(1)} ms (limit ${limit})`);
  if (value > limit) missed.push(label);
}
async function account(base: string, name: string, admin = false) {
  const { result } = await loginAccount(base, name);
  const cookie = responseCookie(result, 'su_session'),
    a = await fixture.store.authenticate(cookie.split('=')[1]);
  assert(a);
  await fixture.store.updateProfile(a.accountId, { ...a.profile, displayName: name });
  if (admin) await setAccountAdmin(fixture.store, cookie);
  return { cookie, account: a };
}
async function freePort() {
  const s = createServer();
  s.listen(0, '127.0.0.1');
  await once(s, 'listening');
  const bound = s.address();
  assert(bound && typeof bound === 'object');
  await new Promise<void>((ok) => s.close(() => ok()));
  return bound.port;
}
async function refusal(base: string, code: 'AUTH_REQUIRED' | 'VOICE_MUTED', cookie?: string) {
  const info: WorldInfo = await (await fetch(base + '/api/world')).json();
  const client = new Client(base, cookie ? { headers: { Cookie: cookie } } : undefined);
  const room = await client.joinById<WorldState>(
    info.roomId,
    { ...info, accountMode: cookie ? 'account' : 'guest' },
    WorldState,
  );
  const replies = new Map<number, VoiceMessage>();
  room.onMessage<VoiceMessage>('voice', (v) => {
    if ('reqId' in v) replies.set(v.reqId, v);
  });
  for (const name of ['inventory', 'commands', 'actionResult', 'resync'])
    room.onMessage(name, () => {});
  try {
    prepareSdk(room);
    await until(() => room.state.players.has(room.sessionId), Boolean, 'SDK ready');
    const check = async (m: VoiceRequest) => {
      room.send('voice', m);
      return until(() => replies.get(m.reqId), Boolean, 'voice response');
    };
    assert.equal((await check({ type: 'voiceJoin', reqId: 1 }))?.type, 'voiceWelcome');
    for (const result of [
      await check({ type: 'createTransport', direction: 'send', reqId: 2 }),
      await check({ type: 'produce', kind: 'audio', rtpParameters: {}, transportId: '', reqId: 3 }),
    ])
      assert.ok(result?.type === 'error' && result.code === code);
  } finally {
    await room.leave();
  }
}
const samples = (p: Page, speaker: string) =>
  voice(p).then((s) => s.tracks.find((t) => t.speaker === speaker));
async function sound(p: Page, speaker: string) {
  return until(
    () => samples(p, speaker),
    (t) => !!t && t.packets > 0 && (t.db ?? -160) > -40,
    'inbound sound',
    8000,
  );
}
async function main() {
  await makeTone(tone);
  const config = readVoiceConfig({
    ...process.env,
    SU_VOICE_ENABLED: 'true',
    VOICE_RTC_PORT: String(await freePort()),
  });
  app = await createGameServer({
    port: 0,
    accounts: fixture,
    voice: config,
    testDiagnostics: true,
  });
  fixture.config.publicOrigin = app.url;
  const { url, room } = app;
  const aa = await account(url, 'Анна', true),
    bb = await account(url, 'Борис');
  async function page(cookie?: string) {
    const browser = await launchVoiceBrowser(engine, tone);
    browsers.push(browser);
    return participant(browser, url, cookie);
  }
  const a = await page(aa.cookie),
    b = await page(bb.cookie),
    g = await page();
  const [ai, bi, gi] = await Promise.all([sid(a), sid(b), sid(g)]);
  const ae = room.state.players.get(ai)!.entityId,
    be = room.state.players.get(bi)!.entityId;
  const guestName = room.state.players.get(gi)!.name;
  for (const p of [a, b, g])
    await until(
      () => voice(p),
      (s) => s.ready,
      'receive transport',
    );
  console.log('Prepared three in-game ' + engine + ' ' + browsers[0].version() + ' players');
  const world = room['world'];
  const position = (id: string, x: number, z: number) => {
    const entity = room.state.players.get(id)!.entityId;
    const p = world.findGroundSpawn([{ x, z }], entity);
    assert(p && world.respawnPlayerAtPosition(entity, p), 'test setup requires clear ground');
  };
  position(ai, -14, -14);
  position(gi, -14, -11);
  position(bi, -12, -14);
  const guestDistance = () => {
    const a = room.state.players.get(ai)!,
      g = room.state.players.get(gi)!;
    return Math.hypot(a.x - g.x, a.y - g.y, a.z - g.z);
  };
  await until(guestDistance, (d) => Math.abs(d - 3) < 0.1, 'guest at 3 metres');
  const first = Date.now();
  await a.keyboard.down('c');
  const incoming = await sound(g, ae);
  metric('V1 guest first sound', Date.now() - first, 3000);
  console.log('V1 guest dBFS', incoming!.db);
  await g.keyboard.press('c');
  assert.equal(await micCalls(g), 0);
  assert.match(await g.locator('#notice').innerText(), /Telegram/);
  await refusal(url, 'AUTH_REQUIRED');
  assert.equal(room.diagnostics().voice.producers, 1);
  await b.keyboard.down('c');
  await Promise.all([sound(a, be), sound(b, ae), sound(g, be)]);
  assert.deepEqual((await voice(g)).tracks.map((t) => t.speaker).sort(), [ae, be].sort());
  assert.equal(
    (await voice(a)).tracks.some((t) => t.speaker === ae),
    false,
  );
  assert.equal(
    (await voice(b)).tracks.some((t) => t.speaker === be),
    false,
  );
  for (const [on, action] of [
    [false, 'up'],
    [true, 'down'],
  ] as const) {
    const started = Date.now();
    await Promise.all([a.keyboard[action]('c'), b.keyboard[action]('c')]);
    await Promise.all(
      [a, b, g].map((p) =>
        until(
          () => p.locator('.player-label.talking').count(),
          (n) => n === (on ? 2 : 0),
          'indicators',
        ),
      ),
    );
    metric('V2 indicators ' + on, Date.now() - started, 300);
  }
  console.log('V2 simultaneous independent RTP, no self');
  // Use real game physics to place the group at the edge of the 40 m laboratory.
  // Normal player movement then crosses both server boundaries on the long diagonal.

  position(ai, -16, -16);
  position(gi, -17, -14);
  position(bi, -13, -13);
  await a.keyboard.up('c');
  await mode(a, 'toggle');
  await a.keyboard.press('c');
  await command(a, '/speed @Борис 4');
  await sound(g, ae);
  const distance = () => {
    const l = room.state.players.get(ai)!,
      s = room.state.players.get(bi)!;
    return Math.hypot(l.x - s.x, l.y - s.y, l.z - s.z);
  };
  const gaps: number[] = [];
  let measuring = true;
  const monitor = (async () => {
    let last = 0;
    while (measuring) {
      const track = await samples(g, ae);
      const now = track?.lastPacketAt;
      if (now && last && now > last) gaps.push(now - last);
      if (now) last = now;
      await wait(30);
    }
  })();
  try {
    await b.keyboard.down('s');
    let outside = Date.now();
    await until(
      distance,
      (d) => {
        if (d <= 35) outside = Date.now();
        return d > 35;
      },
      'server 35m crossing',
      15000,
    );
    await b.keyboard.up('s');
    await until(
      async () => [(await samples(a, be))?.delivering, (await samples(b, ae))?.delivering],
      (r) => r.every((v) => v === false),
      'both consumers paused',
    );
    const last = await Promise.all([samples(a, be), samples(b, ae)]);
    await wait(550);
    const stable = await Promise.all([samples(a, be), samples(b, ae)]);
    assert.deepEqual(
      stable.map((t) => t?.packets),
      last.map((t) => t?.packets),
      'outside RTP counters stable',
    );
    metric(
      'V3 last out-of-range packet',
      Math.max(0, ...stable.map((t) => (t?.lastPacketAt ?? 0) - outside)),
      500,
    );
    await b.keyboard.down('w');
    let inside = Date.now();
    await until(
      distance,
      (d) => {
        if (d > 30) inside = Date.now();
        return d <= 30;
      },
      'server 30m crossing',
    );

    await until(
      async () => [(await samples(a, be))?.packets, (await samples(b, ae))?.packets],
      (r) => r.every((n, i) => n! > stable[i]!.packets),
      'both consumers receive RTP',
    );
    metric('V3 resume', Date.now() - inside, 500);
    await b.keyboard.up('w');
  } finally {
    measuring = false;
    await monitor;
    await b.keyboard.up('s');
    await b.keyboard.up('w');
  }
  assert.ok(gaps.length, 'guest packet-gap samples');
  metric('V3 continuous listener sampled packet gap', Math.max(...gaps), 200);
  assert.equal(room.diagnostics().voice.deliveringNotVisible, 0);
  position(ai, -3, 4);
  position(gi, -5, 6);
  position(bi, 1, 4);
  await wait(350);
  for (const value of ['hold', 'toggle'] as const) {
    await b.keyboard.up('c');
    await mode(b, value);
    if (value === 'hold') await b.keyboard.down('c');
    else await b.keyboard.press('c');
    await until(
      () => voice(b),
      (s) => s.state === 'on',
      'transmitting before drop',
    );
    await b.context().setOffline(true);
    (room.clients.getById(bi)! as WebSocketClient).ref.terminate();
    await until(
      () => room.diagnostics().voice.participants,
      (n) => n === 2,
      'drop clears voice',
    );
    await wait(5000);
    await b.context().setOffline(false);
    await playing(b);
    await sound(b, ae);
    const restored = (await voice(b)).joinedAt;
    assert(restored);
    metric('V4 restored ' + value, Date.now() - restored, 3000);
    assert.equal((await voice(b)).state, 'off');
    assert.equal(room.state.players.get(bi)!.voiceActive, false);
    await b.keyboard.up('c');
  }
  await b.keyboard.press('c');
  await sound(g, be);
  const muteStart = await command(a, '/mute @Борис');
  await until(
    async () => [await samples(a, be), await samples(g, be)],
    (r) => r.every((t) => !t),
    'mute closes remote consumers',
  );
  metric('V5 mute observed', Date.now() - muteStart, 500);
  await sound(b, ae);
  assert.equal((await voice(b)).access.reason, 'VOICE_MUTED');
  await b.keyboard.press('c');
  await hudClick(b, '#leave');
  await until(
    () => room.state.players.has(bi),
    (v) => !v,
    'left world',
  );
  await refusal(url, 'VOICE_MUTED', bb.cookie);
  await b.reload();
  await enter(b);
  await until(
    () => voice(b),
    (s) => s.access.reason === 'VOICE_MUTED',
    'persistent mute',
  );
  await command(a, '/unmute @Борис');
  await until(
    () => voice(b),
    (s) => s.access.canPublish,
    'unmute',
  );
  assert.equal((await voice(b)).state, 'off');
  await b.keyboard.press('c');
  await until(
    () => voice(b),
    (s) => s.state === 'on',
    'new C after unmute',
  );
  await command(a, '/mute @"' + guestName + '"', 'играет гостем');
  console.log('V5 persisted ban, receive retained, unmute and guest moderation');
  await b.keyboard.press('c');
  await mode(b, 'hold');
  await b.keyboard.down('c');
  await until(
    () => voice(b),
    (s) => s.state === 'on',
    'hold before chat',
  );
  await openChat(b);
  await until(
    () => voice(b),
    (s) => s.state === 'off',
    'hold stops in chat',
  );
  await b.keyboard.up('c');
  await b.locator('#chat-input').fill('cс');
  await b.keyboard.press('c');
  assert.equal((await voice(b)).state, 'off');
  await b.keyboard.press('Escape');
  await mode(b, 'toggle');
  await b.keyboard.press('c');
  await until(
    () => voice(b),
    (s) => s.state === 'on',
    'toggle before chat',
  );
  await openChat(b);
  assert.equal((await voice(b)).state, 'on');
  await b.evaluate(() => window.dispatchEvent(new Event('blur')));
  await until(
    () => voice(b),
    (s) => s.state === 'off',
    'blur',
  );
  await b.evaluate(() => window.dispatchEvent(new Event('focus')));
  await b.keyboard.press('Escape');
  await b.keyboard.press('Control+c');
  await b.evaluate(() =>
    window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyC', repeat: true })),
  );
  assert.equal((await voice(b)).state, 'off');
  await mode(b, 'never');
  const calls = await micCalls(b);
  await b.keyboard.press('c');
  assert.equal(await micCalls(b), calls);
  await mode(b, 'hold');
  await b.locator('#help-toggle').click();
  await b.keyboard.press('c');
  assert.equal((await voice(b)).state, 'off');
  await b.locator('#help-close').click();
  await b.evaluate(() =>
    window.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyC', key: 'с', bubbles: true })),
  );
  await until(
    () => voice(b),
    (s) => s.state === 'on',
    'Russian layout physical C',
  );
  await b.locator('#help-toggle').click();
  await b.keyboard.up('c');
  await until(
    () => voice(b),
    (s) => s.state === 'off',
    'keyup in modal',
  );
  await b.locator('#help-close').click();
  console.log('V7 chat, hold/toggle, blur, modifiers, repeat, modal, Russian layout, never');
  const respawningId = await sid(b);
  const preparedAt = (await voice(b)).joinedAt!;
  await b.keyboard.down('c');
  await until(
    () => room.state.players.get(respawningId)?.voiceActive,
    Boolean,
    'publishing before respawn',
  );
  await hudClick(b, '#respawn');
  await until(
    () => voice(b),
    (s) => s.ready && !!s.joinedAt && s.joinedAt > preparedAt && s.state === 'off',
    'fresh receive after respawn',
  );
  await b.keyboard.up('c');
  console.log('Respawn established a fresh receive transport with transmission off');
  await sound(g, ae);
  await volume(g, 0);
  const before = (await samples(g, ae))!.packets;
  await until(
    () => samples(g, ae),
    (t) => !!t && t.gain === 0 && (t.db ?? 0) < -100 && t.packets > before,
    'voice volume zero',
  );
  await volume(g, 80);
  await sound(g, ae);
  await g.locator('#audio-toggle').evaluate((el) => (el as HTMLElement).click());
  await until(
    () => samples(g, ae),
    (t) => !!t && t.gain === 0 && (t.db ?? 0) < -100,
    'master mute',
  );
  await volume(g, 35);
  await g.reload();
  await playing(g);
  assert.equal(await g.locator('#audio-voice-volume').inputValue(), '35');
  assert.equal(await g.locator('#audio-toggle').getAttribute('aria-pressed'), 'false');
  console.log('V8 gain and master mute, persistence');
  const old = await sid(b);
  const logoutContext = await browsers[2].newContext();
  await logoutContext.addCookies([{ name: 'su_session', value: bb.cookie.split('=')[1], url }]);
  const lobby = await logoutContext.newPage();
  await lobby.goto(url);
  await lobby.locator('#account-logout').waitFor();
  await mode(b, 'hold');
  await b.keyboard.down('c');
  await until(() => room.state.players.get(old)?.voiceActive, Boolean, 'publishing before logout');
  const logout = lobby.waitForResponse((r) => r.url() === url + '/api/auth/logout');
  await lobby.locator('#account-logout').click();
  assert.equal((await logout).status(), 204);
  await logoutContext.close();
  await until(
    () => room.state.players.has(old),
    (x) => !x,
    'logout removes player',
  );
  await b.reload();
  await b.locator('#telegram-login').waitFor();
  await enter(b);
  await until(
    () => voice(b),
    (s) => s.ready && s.access.reason === 'AUTH_REQUIRED',
    'guest after logout',
  );
  await sound(b, ae);
  const short = await account(url, 'Таймер');
  const expiring = await participant(browsers[1], url, short.cookie, async () => {
      await fixture.pool.query(
        "UPDATE auth_sessions SET expires_at=now()+interval '12 seconds' WHERE id=$1",
        [short.account.authSessionId],
      );
    }),
    eid = await sid(expiring);
  await until(
    () => voice(expiring),
    (s) => s.ready,
    'short session voice',
  );
  await expiring.keyboard.down('c');
  await until(() => room.state.players.get(eid)?.voiceActive, Boolean, 'short session publishing');
  await until(
    () => room.state.players.has(eid),
    (x) => !x,
    'session expiry',
    15000,
  );
  await expiring.context().close();
  console.log('V6 logout, re-entry as guest and active expiry');
  const pid = app.media.workerPid;
  assert(pid);
  const tick = room.state.serverTick;
  process.kill(pid, 'SIGKILL');
  await Promise.all(
    [a, b, g].map((page, i) =>
      until(
        () => voice(page),
        (s) => !s.access.available && !s.ready,
        'worker death, client ' + i,
      ),
    ),
  );
  await until(
    () => room.state.serverTick,
    (t) => t > tick + 4,
    'physics after worker death',
  );
  assert.equal(room.diagnostics().voice.producers, 0);
  assert.equal(
    (await fetch(url + '/health/ready', { signal: AbortSignal.timeout(3000) })).status,
    200,
  );
  console.log('V10 test-owned worker died; world ready');
  for (const br of browsers.splice(0)) await br.close();
  await app.close();
  app = undefined;
  app = await createGameServer({
    port: 0,
    accounts: fixture,
    voice: readVoiceConfig({ SU_VOICE_ENABLED: 'false' }),
  });
  fixture.config.publicOrigin = app.url;
  const disabled = await launchVoiceBrowser(engine, tone);
  browsers.push(disabled);
  const guest = await participant(disabled, app.url);
  await guest.keyboard.press('c');
  await guest.locator('#notice').filter({ hasText: 'временно недоступен' }).waitFor();
  assert.equal(app.room.diagnostics().voice.enabled, false);
  assert.equal(app.media.workerPid, undefined);
  console.log('V9 disabled game and guest input');
  assert.deepEqual(pageErrors, [], 'uncaught browser errors');
  assert.deepEqual(missed, [], 'latency thresholds');
}
try {
  await main();
} finally {
  await Promise.allSettled(browsers.map((b) => b.close()));
  await app?.close();
  await fixture.close();
  await rm(temp, { recursive: true });
}
