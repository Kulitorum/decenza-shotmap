// One Node process in place of API Gateway + 18 Lambdas + EventBridge. Each
// route calls the unchanged Lambda handler with an API Gateway v2 shaped event,
// so handler code, status codes and JSON shapes stay as they were on AWS.
import { createServer, type IncomingMessage, type ServerResponse } from 'http';
import { randomBytes } from 'crypto';
import type { Duplex } from 'stream';
import type { APIGatewayProxyEventV2, APIGatewayProxyResultV2, APIGatewayProxyWebsocketEventV2 } from 'aws-lambda';
import { WebSocketServer, type WebSocket } from 'ws';

import { closeDb, countCities, db, putCity, sweepExpired } from '../shared/db.js';
import { attachSocket, connectionCount, forgetConnection } from '../shared/connections.js';
import type { CityEntry } from '../shared/types.js';
import citySeed from '../data/cities-sample.json';

import { handler as crashReport } from '../lambdas/crashReport.js';
import { handler as exportShots } from '../lambdas/exportShots.js';
import { handler as getDeviceState } from '../lambdas/getDeviceState.js';
import { handler as getRecentShots } from '../lambdas/getRecentShots.js';
import { handler as getStats } from '../lambdas/getStats.js';
import { handler as ingestShot } from '../lambdas/ingestShot.js';
import { handler as libraryCreate } from '../lambdas/libraryCreate.js';
import { handler as libraryDelete } from '../lambdas/libraryDelete.js';
import { handler as libraryDownload } from '../lambdas/libraryDownload.js';
import { handler as libraryFlag } from '../lambdas/libraryFlag.js';
import { handler as libraryGet } from '../lambdas/libraryGet.js';
import { handler as libraryList } from '../lambdas/libraryList.js';
import { handler as translationGet } from '../lambdas/translationGet.js';
import { handler as translationList } from '../lambdas/translationList.js';
import { handler as translationUpload } from '../lambdas/translationUpload.js';
import { handler as translationUploadUrl } from '../lambdas/translationUploadUrl.js';
import { handler as wsConnect } from '../lambdas/wsConnect.js';
import { handler as wsDisconnect } from '../lambdas/wsDisconnect.js';
import { handler as wsMessage } from '../lambdas/wsMessage.js';

const HOST = process.env.HOST || '127.0.0.1';
const PORT = parseInt(process.env.PORT || '8098', 10);
const MAX_BODY_BYTES = 10 * 1024 * 1024;     // API Gateway HTTP API payload limit
const MAX_WS_MESSAGE_BYTES = 1024 * 1024;    // screen-relay frames are ~32 KB
const HEARTBEAT_MS = 30_000;

type HttpHandler = (event: APIGatewayProxyEventV2) => Promise<APIGatewayProxyResultV2>;

interface Route {
  method: string;
  pattern: RegExp;
  params: string[];
  handler: HttpHandler;
}

// Route list from infra/api_gateway.tf, plus the translation upload target.
const routes: Route[] = ([
  ['POST', '/v1/shots', ingestShot],
  ['GET', '/v1/stats', getStats],
  ['GET', '/v1/shots/recent', getRecentShots],
  ['POST', '/v1/crash-report', crashReport],
  ['POST', '/v1/library/entries', libraryCreate],
  ['GET', '/v1/library/entries', libraryList],
  ['GET', '/v1/library/entries/{id}', libraryGet],
  ['POST', '/v1/library/entries/{id}/download', libraryDownload],
  ['DELETE', '/v1/library/entries/{id}', libraryDelete],
  ['POST', '/v1/library/entries/{id}/flag', libraryFlag],
  ['GET', '/v1/translations/upload-url', translationUploadUrl],
  ['PUT', '/v1/translations/upload/{code}', translationUpload],
  ['GET', '/v1/translations/languages', translationList],
  ['GET', '/v1/translations/languages/{code}', translationGet],
  ['GET', '/v1/device-state', getDeviceState],
] as Array<[string, string, HttpHandler]>).map(([method, path, handler]) => {
  const params: string[] = [];
  const source = path.replace(/\{(\w+)\}/g, (_, name: string) => {
    params.push(name);
    return '([^/]+)';
  });
  return { method, pattern: new RegExp(`^${source}$`), params, handler };
});

// API Gateway's cors_configuration (infra/api_gateway.tf) answered preflights itself.
const CORS_PREFLIGHT_HEADERS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, PUT, DELETE, OPTIONS',
  'access-control-allow-headers': 'Content-Type, x-api-key, X-Device-Id',
  'access-control-max-age': '86400',
};

const TEXT_CONTENT_TYPE = /^(text\/|application\/(json|x-www-form-urlencoded|xml))/i;

/** Caddy sets X-Forwarded-For to the real client; trust it only from loopback. */
function clientIp(req: IncomingMessage): string {
  const remote = req.socket.remoteAddress || '';
  const forwarded = req.headers['x-forwarded-for'];
  if (forwarded && (remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1')) {
    return String(forwarded).split(',')[0].trim();
  }
  return remote;
}

function singleHeaders(req: IncomingMessage): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(req.headers)) {
    if (value !== undefined) headers[name] = Array.isArray(value) ? value.join(',') : value;
  }
  return headers;
}

function queryParams(url: URL): Record<string, string> | undefined {
  const params: Record<string, string> = {};
  for (const key of new Set(url.searchParams.keys())) {
    params[key] = url.searchParams.getAll(key).join(',');
  }
  return Object.keys(params).length > 0 ? params : undefined;
}

function readBody(req: IncomingMessage): Promise<Buffer | null> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        resolve(null);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function writeResult(res: ServerResponse, result: APIGatewayProxyResultV2): void {
  if (typeof result === 'string') {
    res.writeHead(200, { 'content-type': 'application/json', 'access-control-allow-origin': '*' });
    res.end(result);
    return;
  }
  const headers: Record<string, string> = {};
  for (const [name, value] of Object.entries(result.headers || {})) {
    headers[name.toLowerCase()] = String(value);
  }
  headers['access-control-allow-origin'] ??= '*';
  if (result.body !== undefined) headers['content-type'] ??= 'application/json';
  res.writeHead(result.statusCode ?? 200, headers);
  res.end(result.body === undefined ? undefined
    : Buffer.from(result.body, result.isBase64Encoded ? 'base64' : 'utf-8'));
}

async function handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url || '/', 'http://localhost');
  const method = (req.method || 'GET').toUpperCase();

  if (method === 'GET' && url.pathname === '/healthz') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, connections: connectionCount() }));
    return;
  }
  if (method === 'OPTIONS') {
    res.writeHead(204, CORS_PREFLIGHT_HEADERS);
    res.end();
    return;
  }

  let match: RegExpExecArray | null = null;
  const route = routes.find(r => r.method === method && (match = r.pattern.exec(url.pathname)));
  if (!route || !match) {
    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ message: 'Not Found' }));
    return;
  }
  const pathParameters: Record<string, string> = {};
  route.params.forEach((name, i) => { pathParameters[name] = decodeURIComponent(match![i + 1]); });

  const body = await readBody(req);
  if (body === null) {
    res.writeHead(413, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ message: 'Request Entity Too Large' }));
    return;
  }
  const headers = singleHeaders(req);
  const isText = TEXT_CONTENT_TYPE.test(headers['content-type'] || 'application/json');

  const event = {
    version: '2.0',
    routeKey: `${method} ${url.pathname}`,
    rawPath: url.pathname,
    rawQueryString: url.search.slice(1),
    headers,
    queryStringParameters: queryParams(url),
    pathParameters: route.params.length > 0 ? pathParameters : undefined,
    body: body.length > 0 ? body.toString(isText ? 'utf-8' : 'base64') : undefined,
    isBase64Encoded: body.length > 0 && !isText,
    requestContext: {
      http: { method, path: url.pathname, protocol: 'HTTP/1.1', sourceIp: clientIp(req), userAgent: headers['user-agent'] || '' },
      requestId: randomBytes(8).toString('hex'),
      timeEpoch: Date.now(),
    },
  } as unknown as APIGatewayProxyEventV2;

  writeResult(res, await route.handler(event));
}

// ---------- WebSocket (replaces the API Gateway WebSocket API) ----------

function wsEvent(connectionId: string, routeKey: string, extra: Record<string, unknown> = {}): APIGatewayProxyWebsocketEventV2 {
  return {
    requestContext: { connectionId, routeKey, eventType: routeKey === '$connect' ? 'CONNECT' : routeKey === '$disconnect' ? 'DISCONNECT' : 'MESSAGE' },
    isBase64Encoded: false,
    ...extra,
  } as unknown as APIGatewayProxyWebsocketEventV2;
}

const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_WS_MESSAGE_BYTES });
const alive = new WeakMap<WebSocket, boolean>();

async function onUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> {
  const url = new URL(req.url || '/', 'http://localhost');
  const connectionId = randomBytes(12).toString('base64url');

  wss.handleUpgrade(req, socket, head, async ws => {
    alive.set(ws, true);
    ws.on('pong', () => alive.set(ws, true));
    attachSocket(connectionId, ws);

    // Messages are handled one at a time per connection, in arrival order.
    let queue: Promise<unknown> = Promise.resolve();
    const enqueue = (work: () => Promise<unknown>) => {
      queue = queue.then(work).catch(err => console.error(`WebSocket ${connectionId}:`, err));
      return queue;
    };

    enqueue(async () => {
      const result = await wsConnect(wsEvent(connectionId, '$connect', { queryStringParameters: queryParams(url) }));
      if (typeof result !== 'string' && result.statusCode && result.statusCode >= 400) ws.close(1011);
    });
    ws.on('message', (data: Buffer, isBinary: boolean) => {
      enqueue(() => wsMessage(wsEvent(connectionId, '$default', {
        body: data.toString(isBinary ? 'base64' : 'utf-8'),
        isBase64Encoded: isBinary,
      })));
    });
    ws.on('close', () => {
      enqueue(async () => {
        await wsDisconnect(wsEvent(connectionId, '$disconnect'));
        forgetConnection(connectionId);
      });
    });
    ws.on('error', err => console.error(`WebSocket ${connectionId} error:`, err.message));
  });
}

// Detects phones and tablets that vanished without a close frame.
const heartbeat = setInterval(() => {
  for (const ws of wss.clients) {
    if (!alive.get(ws)) {
      ws.terminate();
      continue;
    }
    alive.set(ws, false);
    ws.ping();
  }
}, HEARTBEAT_MS);

// ---------- Startup ----------

db();
if (countCities() === 0) {
  for (const city of citySeed as CityEntry[]) putCity(city);
  console.log(`Seeded ${countCities()} cities`);
}

const runExport = () => exportShots().catch(err => console.error('Export failed:', err));
const exportTimer = setInterval(runExport, 60_000);
const sweepTimer = setInterval(() => { try { sweepExpired(); } catch (err) { console.error('Sweep failed:', err); } }, 600_000);
runExport();

const server = createServer((req, res) => {
  handleHttp(req, res).catch(err => {
    console.error(`${req.method} ${req.url} failed:`, err);
    if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ message: 'Internal Server Error' }));
  });
});
server.on('upgrade', (req, socket, head) => {
  onUpgrade(req, socket, head).catch(err => {
    console.error('Upgrade failed:', err);
    socket.destroy();
  });
});
server.listen(PORT, HOST, () => console.log(`decenza backend listening on ${HOST}:${PORT}`));

function shutdown(): void {
  clearInterval(heartbeat);
  clearInterval(exportTimer);
  clearInterval(sweepTimer);
  for (const ws of wss.clients) ws.close(1001);
  server.close(() => {
    closeDb();
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 5000).unref();
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
