import { createHmac, randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage } from 'node:http';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { createWorker } from 'mediasoup';
import { WebSocketServer, WebSocket } from 'ws';
import { assertVoiceRange, type VoiceRange } from '@su/contracts';
import { SPIKE_RANGE } from './range';
import { SpikeRoom, type Peer } from './room';
import { SIGNAL_LIMIT, type Request } from './protocol';

const env = process.env;
const token = env.VOICE_SPIKE_TOKEN;
if (!token) throw Error('Set VOICE_SPIKE_TOKEN before starting the spike');
const signed = (purpose: string) => createHmac('sha256', token).update(purpose).digest('base64url');
const participant = signed('participant'),
  cookie = 'voice_spike=' + signed('assets');
const base = '/' + (env.VOICE_BASE_PATH ?? '').split('/').filter(Boolean).join('/');
const prefix = base === '/' ? '' : base;
const range = { ...SPIKE_RANGE };
for (const key of Object.keys(range) as (keyof VoiceRange)[]) {
  const value = env['VOICE_RANGE_' + key.toUpperCase()];
  if (value !== undefined) range[key] = Number(value);
}
assertVoiceRange(range);
const rtcPort = Number(env.VOICE_RTC_PORT ?? 40000);
const listenInfo = {
  ip: env.VOICE_RTC_LISTEN_IP ?? '127.0.0.1',
  port: rtcPort,
  announcedAddress: env.VOICE_ANNOUNCED_ADDRESS,
};
if (listenInfo.ip === '0.0.0.0' && !listenInfo.announcedAddress)
  throw Error('Set VOICE_ANNOUNCED_ADDRESS for a wildcard RTC bind');
const turnUrls = env.TURN_URLS?.split(',')
  .map((s) => s.trim())
  .filter(Boolean);
const turnSecret = env.TURN_SECRET;
if (!!turnUrls?.length !== !!turnSecret) throw Error('Configure both TURN_URLS and TURN_SECRET');
function iceServers(peerId: string): RTCIceServer[] {
  if (!turnUrls || !turnSecret) return [];
  const username = Math.floor(Date.now() / 1000 + 3600) + ':' + peerId;
  return [
    {
      urls: turnUrls,
      username,
      credential: createHmac('sha1', turnSecret).update(username).digest('base64'),
    },
  ];
}
const web = new URL('../web/', import.meta.url);
const [bundle, login, page] = await Promise.all([
  build({
    entryPoints: [fileURLToPath(new URL('client.ts', web))],
    bundle: true,
    format: 'esm',
    target: 'es2022',
    write: false,
    logLevel: 'silent',
  }),
  readFile(new URL('login.html', web)),
  readFile(new URL('index.html', web)),
]);
const worker = await createWorker();
const router = await worker.createRouter({
  mediaCodecs: [
    {
      kind: 'audio',
      mimeType: 'audio/opus',
      clockRate: 48000,
      channels: 2,
      parameters: { useinbandfec: 1, usedtx: 1 },
    },
  ],
});
const rtcServer = await worker.createWebRtcServer({
  listenInfos: [
    { ...listenInfo, protocol: 'udp' },
    { ...listenInfo, protocol: 'tcp' },
  ],
});
const room = new SpikeRoom(worker, router, rtcServer, range);
const capabilities = {
  ...router.rtpCapabilities,
  headerExtensions: router.rtpCapabilities.headerExtensions?.filter((h) => h.kind === 'audio'),
};

async function body(req: IncomingMessage) {
  let text = '';
  for await (const chunk of req) {
    text += chunk;
    if (Buffer.byteLength(text) > SIGNAL_LIMIT) throw Error('BODY_TOO_LARGE');
  }
  return JSON.parse(text);
}
function route(url: string) {
  const path = new URL(url, 'http://localhost').pathname;
  return prefix && path.startsWith(prefix + '/') ? path.slice(prefix.length) : path;
}
const http = createServer(async (req, res) => {
  const path = route(req.url ?? '/');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Referrer-Policy', 'no-referrer');
  const json = (code: number, result: unknown) => {
    res.writeHead(code, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify(result));
  };
  try {
    if (prefix && path === prefix) {
      res.writeHead(308, { Location: prefix + '/' });
      return res.end();
    }
    if (path === '/access' && req.method === 'POST') {
      const m = await body(req);
      if (m.token !== token && m.token !== participant)
        return json(403, { error: 'INVALID_TOKEN' });
      res.setHeader(
        'Set-Cookie',
        cookie +
          '; HttpOnly; SameSite=Strict; Path=' +
          (prefix || '/') +
          (req.headers['x-forwarded-proto'] === 'https' ? '; Secure' : ''),
      );
      return json(200, { ok: true });
    }
    if (path.startsWith('/control/')) {
      if (req.headers.authorization !== 'Bearer ' + token)
        return json(403, { error: 'CONTROL_TOKEN_REQUIRED' });
      if (req.method === 'GET' && path === '/control/clock') return json(200, { at: Date.now() });
      if (req.method === 'GET' && path === '/control/participant-token')
        return json(200, { participantToken: participant });
      if (req.method === 'GET' && path === '/control/state') return json(200, await room.state());
      if (req.method !== 'POST') return json(405, { error: 'METHOD' });
      const m = await body(req);
      switch (path) {
        case '/control/positions':
          return json(200, room.control.move(m.peers));
        case '/control/mute':
        case '/control/unmute':
          room.mute(m.peerId, path === '/control/mute');
          break;
        case '/control/scenario':
          room.control.startScenario(m.name);
          break;
        default:
          return json(404, { error: 'UNKNOWN_CONTROL' });
      }
      return json(200, { at: Date.now() });
    }
    if (req.method !== 'GET' || !['/', '/client.js'].includes(path))
      return json(404, { error: 'NOT_FOUND' });
    const admitted = req.headers.cookie?.split('; ').includes(cookie);
    if (!admitted && path !== '/') return json(403, { error: 'TOKEN_REQUIRED' });
    if (path === '/client.js') {
      res.setHeader('Content-Type', 'text/javascript');
      return res.end(bundle.outputFiles[0].contents);
    }
    const loginRequested = new URL(req.url ?? '/', 'http://localhost').searchParams.has('login');
    res.setHeader('Content-Type', 'text/html; charset=utf-8');
    res.end(admitted && !loginRequested ? page : login);
  } catch (e) {
    json(400, { error: (e as Error).message });
  }
});
const sockets = new WebSocketServer({
  noServer: true,
  maxPayload: SIGNAL_LIMIT,
  perMessageDeflate: false,
});
http.on('upgrade', (req, socket, head) => {
  if (route(req.url ?? '/') !== '/ws') return socket.destroy();
  sockets.handleUpgrade(req, socket, head, (ws) => sockets.emit('connection', ws));
});
sockets.on('connection', (ws: WebSocket) => {
  let peer: Peer | undefined;
  const authTimer = setTimeout(() => {
    if (!peer) ws.close(1008, 'hello required');
  }, 5000);
  const send = (message: unknown) => {
    if (ws.readyState !== WebSocket.OPEN) return;
    const raw = JSON.stringify(message),
      size = Buffer.byteLength(raw);
    room.maxMessageBytes = Math.max(room.maxMessageBytes, size);
    if (size > SIGNAL_LIMIT) {
      ws.close(1009, 'message too large');
      return;
    }
    ws.send(raw);
  };
  let queue = Promise.resolve();
  ws.on('message', (data, binary) => {
    if (binary) {
      ws.close(1003, 'JSON required');
      return;
    }
    room.maxMessageBytes = Math.max(room.maxMessageBytes, Buffer.byteLength(data.toString()));
    queue = queue.then(async () => {
      if (ws.readyState !== WebSocket.OPEN) return;
      let reqId: number | undefined;
      try {
        const m = JSON.parse(data.toString()) as Request;
        reqId = m.reqId;
        if (!Number.isSafeInteger(reqId)) throw Error('INVALID_REQUEST');
        if (m.type === 'hello') {
          if (
            peer ||
            (m.token !== token && m.token !== participant) ||
            !['speaker', 'listener', 'control'].includes(m.role) ||
            (m.role === 'control' && m.token !== token) ||
            typeof m.name !== 'string' ||
            !/^[\p{L}\p{N}_-]{1,32}$/u.test(m.name)
          )
            throw Error('INVALID_HELLO');
          if ([...room.peers.values()].some((p) => p.name === m.name)) throw Error('NAME_IN_USE');
          if (
            m.role !== 'control' &&
            [...room.peers.values()].filter((p) => p.role !== 'control').length >= 20
          )
            throw Error('FULL');
          peer = {
            id: randomUUID(),
            name: m.name,
            role: m.role,
            send,
            transports: {},
            publicationEpoch: 0,
          };
          room.peers.set(peer.id, peer);
          clearTimeout(authTimer);
          send({
            type: 'welcome',
            reqId,
            peerId: peer.id,
            routerRtpCapabilities: capabilities,
            iceServers: iceServers(peer.id),
            range,
            participantToken: peer.role === 'control' ? participant : undefined,
          });
          for (const other of room.peers.values())
            if (other.producer && !other.producer.paused)
              send({ type: 'talking', peerId: other.id, on: true });
        } else {
          if (!peer) throw Error('HELLO_REQUIRED');
          send({ ...(await room.request(peer, m)), reqId });
        }
      } catch (e) {
        send({ type: 'error', reqId, code: (e as Error).message });
      }
    });
  });
  ws.on('error', () => ws.terminate());
  ws.on('close', () => {
    clearTimeout(authTimer);
    if (peer) room.drop(peer);
  });
});
function close() {
  for (const ws of sockets.clients) ws.terminate();
  sockets.close();
  room.close();
  http.close();
  http.closeAllConnections();
}
worker.on('died', () => {
  process.exitCode = 1;
  close();
});
process.once('SIGINT', close);
process.once('SIGTERM', close);
http.listen(Number(env.VOICE_SPIKE_PORT ?? 2580), env.VOICE_SPIKE_HOST ?? '127.0.0.1', () => {
  const addr = http.address();
  console.log('Voice spike ready on', typeof addr === 'object' && addr ? addr.port : addr);
});
