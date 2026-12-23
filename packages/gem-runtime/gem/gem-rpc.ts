// Native HTTP/2 gRPC & HTTPS client for Hachimi's Janus (Gemini) CLI/Author.
// Every single connection routes strictly through Hachimi's locked egress bridge (startBridge + createGuard, fail-closed).
// Matches official Gemini.app (JanusMacOS/1.159.5.1849) HTTP/2 gRPC wire headers & PING keepalive behavior.
import { lookup, resolve4 } from 'node:dns/promises';
import { existsSync, readFileSync } from 'node:fs';
import http2 from 'node:http2';
import net from 'node:net';
import { join } from 'node:path';
import tls from 'node:tls';
import { gunzipSync } from 'node:zlib';
import { resolveOrangeFingerDir } from '../config.ts';
import { startBridge } from '../guard-bridge.ts';
import { loadGuardConfigFor } from '../guard-config.ts';
import { createGuard } from '../guard-network.ts';
import { GrpcFrameParser, grpcFrame } from './gem-proto.ts';

const getOrangeFingerDir = (): string => resolveOrangeFingerDir();

export const ROBIN_HOST = 'robinfrontend-pa.googleapis.com';
export const OXYGEN_HOST = 'oxygen-pa.googleapis.com';
export const SIGNALER_HOST = 'signaler-pa.googleapis.com';
export const JANUS_APP_VERSION = '1.159.5.1849';
export const JANUS_USER_AGENT = 'JanusMacOS grpc-swift grpc-objc';
export const JANUS_HTTP_USER_AGENT = `JanusMacOS/${JANUS_APP_VERSION}`;

const H2_KEEPALIVE_INTERVAL_MS = 30000;
const H2_KEEPALIVE_TIMEOUT_MS = 10000;

export type GemLogFn = (event: string, data?: Record<string, unknown>) => void;

export interface GuardEgressSpec {
  scheme: string;
  host: string;
  port: number;
  username?: string;
  password?: string;
  expectedIp?: string | null;
  timezone?: string | null;
  locale?: string | null;
}

export interface GuardConfigRecord {
  id?: string;
  egress: GuardEgressSpec;
  probe?: unknown;
}

export interface LockedEgressHandle {
  egressId: string;
  ip: string;
  timezone: string;
  locale: string;
  proxyUrl: string;
  proxyHost: string;
  proxyPort: number;
  isOpen(): boolean;
  recheck(): Promise<void>;
  close(): void;
}

export interface OpenLockedEgressOptions {
  profileId?: string | null;
  log?: GemLogFn | null;
  watch?: boolean;
}

export interface ConnectTlsViaProxyOptions {
  proxyHost: string;
  proxyPort: number;
  targetHost: string;
  targetPort?: number;
  alpnProtocols?: string[];
  timeoutMs?: number;
  retries?: number;
  signal?: AbortSignal | null;
}

export interface HttpsProxyRequestOptions {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  body?: Buffer | string | null;
  timeoutMs?: number;
  signal?: AbortSignal | null;
}

export interface HttpsProxyResponse {
  status: number;
  headers: Record<string, string>;
  body: Buffer;
  text: string;
}

export interface ManagedHttp2Session extends http2.ClientHttp2Session {
  _goaway?: boolean;
  _errored?: boolean;
  isUsable: () => boolean;
}

export interface ConnectH2Options {
  keepalive?: boolean;
  signal?: AbortSignal | null;
}

export interface UnaryGrpcOptions {
  path: string;
  payload?: Buffer | Uint8Array | null;
  accessToken?: string;
  apiKey?: string;
  extraHeaders?: Record<string, string>;
  timeoutMs?: number;
}

export interface UnaryGrpcResult {
  httpStatus: number;
  rstCode: number;
  grpcStatus: number | null;
  grpcMessage: string;
  headers: http2.IncomingHttpHeaders;
  trailers: http2.IncomingHttpHeaders;
  messages: Buffer[];
  payload: Buffer;
  raw: Buffer;
}

export interface BidiGrpcOptions {
  path: string;
  accessToken?: string;
  apiKey?: string;
  extraHeaders?: Record<string, string>;
}

export interface BidiGrpcEndInfo {
  httpStatus: number;
  grpcStatus: number | null;
  grpcMessage: string;
  headers: http2.IncomingHttpHeaders;
  trailers: http2.IncomingHttpHeaders;
  cancelled: boolean;
}

export interface BidiGrpcStream {
  send(payloadBuf: Buffer | Uint8Array | null | undefined): void;
  halfClose(): void;
  cancel(): void;
  onMessage(fn: (data: Buffer) => void): this;
  onHeaders(fn: (headers: http2.IncomingHttpHeaders) => void): this;
  onEnd(fn: (info: BidiGrpcEndInfo) => void): this;
  onError(fn: (err: Error) => void): this;
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const safeDecodeUri = (s: unknown): string => {
  try { return decodeURIComponent(String(s || '')); } catch { return String(s || ''); }
};

function normalizeLocale(raw: unknown): string {
  const s = String(raw || '').trim();
  if (!s) return 'en-US';
  const clean = s.split('.')[0].replace(/_/g, '-');
  return /^[a-z]{2}(?:-[A-Za-z0-9]{2,4})?$/.test(clean) ? clean : 'en-US';
}

/** Race TCP connect across all A-records (Happy Eyeballs, like Mihomo) so a dead round-robin IP never stalls proxy open. */
async function resolveBestProxyIp(host: string, port: number | string): Promise<string> {
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(host)) return host;
  let ips: string[] = [];
  try { ips = await resolve4(host); } catch {}
  if (!ips.length) {
    const r = await lookup(host, { family: 4 });
    return r.address;
  }
  if (ips.length === 1) return ips[0];
  try {
    return await Promise.any(ips.map((ip) => new Promise<string>((res, rej) => {
      const s = net.connect({ host: ip, port: Number(port), family: 4 });
      const t = setTimeout(() => { s.destroy(); rej(new Error('timeout')); }, 3500);
      s.once('connect', () => { clearTimeout(t); s.destroy(); res(ip); });
      s.once('error', (e) => { clearTimeout(t); s.destroy(); rej(e); });
    })));
  } catch {
    return ips[0];
  }
}

/** Load per-profile SOCKS5/HTTP proxy & geo metadata from orangeFinger when egressId is not in Hachimi guard.json. */
async function loadOrangeFingerEgress(profileId: string | null | undefined): Promise<GuardConfigRecord | null> {
  if (!profileId) return null;
  const metaPath = join(getOrangeFingerDir(), 'profiles', profileId, 'metadata.json');
  if (!existsSync(metaPath)) return null;
  const meta = JSON.parse(readFileSync(metaPath, 'utf8')) as {
    proxy_id?: string;
    wayfern_config?: { location?: string | { timezone?: string; language?: string } };
  };
  const proxyId = meta?.proxy_id;
  if (!proxyId) return null;
  const proxyPath = join(getOrangeFingerDir(), 'proxies', `${proxyId}.json`);
  if (!existsSync(proxyPath)) return null;
  const p = JSON.parse(readFileSync(proxyPath, 'utf8')) as {
    name?: string;
    proxy_settings?: {
      host?: string;
      port?: number | string;
      proxy_type?: string;
      username?: string;
      password?: string;
    };
  };
  const ps = p?.proxy_settings || {};
  if (!ps.host || !ps.port) return null;
  const hostIp = await resolveBestProxyIp(String(ps.host).trim(), ps.port);
  const ipMatch = String(p.name || '').match(/(\d{1,3}(?:\.\d{1,3}){3})/);
  let tz = '';
  let lang = '';
  try {
    const loc = meta?.wayfern_config?.location;
    const locObj = typeof loc === 'string' ? (JSON.parse(loc) as { timezone?: string; language?: string }) : loc;
    if (locObj?.timezone) tz = String(locObj.timezone);
    if (locObj?.language) lang = String(locObj.language);
  } catch {}
  return {
    id: p.name || proxyId,
    egress: {
      scheme: ps.proxy_type || 'socks5',
      host: hostIp,
      port: Number(ps.port),
      username: ps.username || '',
      password: ps.password || '',
      expectedIp: ipMatch ? ipMatch[1] : null,
      timezone: tz || null,
      locale: lang || null,
    },
    probe: null,
  };
}

/**
 * Open a per-account locked exit bridge (using Hachimi's exact guard-bridge + guard-network).
 * Supports both Hachimi guard.json egressIds (jp-17, jp-24, us) and orangeFinger profile proxies.
 * Caller MUST call `egress.close()` when done (or hold open for a session).
 */
export async function openLockedEgress(
  root: string,
  egressId: string | null | undefined,
  { profileId = null, log = null, watch = true }: OpenLockedEgressOptions = {},
): Promise<LockedEgressHandle> {
  let cfg: GuardConfigRecord | null = null;
  if (egressId) {
    try { cfg = loadGuardConfigFor(root, egressId) as GuardConfigRecord | null; } catch {}
  }
  if (!cfg && profileId) {
    cfg = await loadOrangeFingerEgress(profileId);
  }
  if (!cfg) {
    throw new Error(`gem-rpc: no locked egress config for egressId=${egressId || 'none'} profileId=${profileId || 'none'} (fail-closed)`);
  }
  const resolvedCfg = cfg;
  const bridge = await startBridge(
    { egress: resolvedCfg.egress },
    { onDeny(target: unknown) { log?.('gem-egress-denied', { egressId: egressId || resolvedCfg.id, target }); } },
  ) as { port: number; block?: () => void; close?: () => void };
  let guard: ReturnType<typeof createGuard> | null = null;
  let closed = false;
  const closeAll = (): void => {
    if (closed) return;
    closed = true;
    try { guard?.stop?.(); } catch {}
    try { bridge.block?.(); } catch {}
    try { bridge.close?.(); } catch {}
  };
  const verifiedIp = resolvedCfg.egress.expectedIp || '';
  const timezone = resolvedCfg.egress.timezone || 'America/Los_Angeles';
  const locale = normalizeLocale(resolvedCfg.egress.locale || 'en-US');
  if (resolvedCfg.egress.expectedIp) {
    guard = createGuard({
      proxyPort: bridge.port,
      expectedIp: resolvedCfg.egress.expectedIp,
      probe: resolvedCfg.probe,
      probeAttempts: watch ? 10 : 3,
      intervalMs: 60000,
      onFailure() {
        log?.('gem-egress-failed-closed', { egressId: egressId || resolvedCfg.id, expectedIp: resolvedCfg.egress.expectedIp });
        closeAll();
      },
    });
  }
  try {
    if (guard) {
      await guard.check();
      if (watch) guard.startWatch();
    }
    return {
      egressId: egressId || resolvedCfg.id || '',
      ip: verifiedIp,
      timezone,
      locale,
      proxyUrl: `http://127.0.0.1:${bridge.port}`,
      proxyHost: '127.0.0.1',
      proxyPort: bridge.port,
      isOpen() { return !closed && (!guard || guard.allow()); },
      async recheck() {
        if (closed) throw new Error('egress bridge is closed');
        if (guard) await guard.check();
      },
      close: closeAll,
    };
  } catch (err) {
    closeAll();
    throw err;
  }
}

function connectTlsViaProxyOnce({
  proxyHost,
  proxyPort,
  targetHost,
  targetPort = 443,
  alpnProtocols = ['h2'],
  timeoutMs = 20000,
  signal = null,
}: Omit<ConnectTlsViaProxyOptions, 'retries'>): Promise<tls.TLSSocket> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Error('aborted'));
    let settled = false;
    let tlsSock: tls.TLSSocket | null = null;
    const sock = net.connect({ host: proxyHost, port: proxyPort, family: 4 });
    const onAbort = () => fail(new Error('aborted'));
    const cleanupSignal = () => {
      if (signal) {
        try { signal.removeEventListener('abort', onAbort); } catch {}
      }
    };
    const timer = setTimeout(() => {
      fail(new Error(`proxy CONNECT timeout to ${targetHost}:${targetPort}`));
    }, timeoutMs);

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanupSignal();
      if (tlsSock) {
        try { tlsSock.destroy(); } catch {}
      }
      try { sock.destroy(); } catch {}
      reject(err);
    };

    if (signal) signal.addEventListener('abort', onAbort, { once: true });

    sock.on('error', fail);
    sock.on('close', () => {
      if (!settled) fail(new Error(`proxy CONNECT closed prematurely (${targetHost})`));
    });
    sock.on('connect', () => {
      sock.write(`CONNECT ${targetHost}:${targetPort} HTTP/1.1\r\nHost: ${targetHost}:${targetPort}\r\nConnection: keep-alive\r\n\r\n`);
    });

    let headerBuf: Buffer = Buffer.alloc(0);
    const onData = (chunk: Buffer) => {
      if (settled) return;
      headerBuf = Buffer.concat([headerBuf, chunk]);
      if (headerBuf.length > 16384) {
        return fail(new Error(`proxy CONNECT header too large (${targetHost})`));
      }
      const idx = headerBuf.indexOf('\r\n\r\n');
      if (idx === -1) return;
      sock.removeListener('data', onData);
      const headText = headerBuf.subarray(0, idx).toString('latin1');
      const rest = headerBuf.subarray(idx + 4);
      const lines = headText.split('\r\n');
      const statusLine = lines[0] || '';
      if (!/^HTTP\/1\.[01]\s+200\b/.test(statusLine)) {
        const whyLine = lines.find((l) => /^x-bridge-error:/i.test(l));
        const why = whyLine ? whyLine.slice(whyLine.indexOf(':') + 1).trim() : '';
        return fail(new Error(`proxy CONNECT rejected (${targetHost}): ${statusLine}${why ? ` [${why}]` : ''}`));
      }
      if (rest.length) sock.unshift(rest);
      const connectedTls = tls.connect({
        socket: sock,
        servername: targetHost,
        ALPNProtocols: alpnProtocols,
      });
      tlsSock = connectedTls;
      connectedTls.once('secureConnect', () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        cleanupSignal();
        resolve(connectedTls);
      });
      connectedTls.on('error', (err) => {
        if (!settled) fail(err);
      });
      connectedTls.on('close', () => {
        if (!settled) fail(new Error(`TLS closed before secureConnect (${targetHost})`));
      });
    };
    sock.on('data', onData);
  });
}

/** Establish an HTTP CONNECT tunnel through the local locked exit bridge with 1 automatic retry on transient proxy jitter. */
export async function connectTlsViaProxy({
  proxyHost,
  proxyPort,
  targetHost,
  targetPort = 443,
  alpnProtocols = ['h2'],
  timeoutMs = 20000,
  retries = 1,
  signal = null,
}: ConnectTlsViaProxyOptions): Promise<tls.TLSSocket> {
  let lastErr: unknown;
  for (let attempt = 0; attempt <= retries; attempt++) {
    if (signal?.aborted) throw new Error('aborted');
    try {
      return await connectTlsViaProxyOnce({ proxyHost, proxyPort, targetHost, targetPort, alpnProtocols, timeoutMs, signal });
    } catch (err) {
      lastErr = err;
      const msg = String((err as Error | null)?.message || '');
      const retryable = /502|timeout|ECONNRESET|EPIPE|socket hang up|TLS/i.test(msg);
      if (!retryable || attempt >= retries || signal?.aborted) throw err;
      await sleep(350 * (attempt + 1));
    }
  }
  throw lastErr;
}

/** Perform an HTTPS/1.1 JSON/form/binary request strictly through the locked proxy bridge. */
export async function httpsRequestViaProxy(
  egress: Pick<LockedEgressHandle, 'proxyHost' | 'proxyPort'>,
  { url, method = 'POST', headers = {}, body = null, timeoutMs = 25000, signal = null }: HttpsProxyRequestOptions,
): Promise<HttpsProxyResponse> {
  const u = new URL(url);
  const port = u.port ? Number(u.port) : 443;
  const tlsSock = await connectTlsViaProxy({
    proxyHost: egress.proxyHost,
    proxyPort: egress.proxyPort,
    targetHost: u.hostname,
    targetPort: port,
    alpnProtocols: ['http/1.1'],
    timeoutMs,
    signal,
  });

  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      try { tlsSock.destroy(); } catch {}
      return reject(new Error('aborted'));
    }
    const bodyBuf = body == null ? Buffer.alloc(0) : (Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8'));
    const pathAndQuery = `${u.pathname}${u.search}`;
    const hdrs: Record<string, string> = {
      Host: u.host,
      'User-Agent': JANUS_HTTP_USER_AGENT,
      Connection: 'close',
      ...headers,
    };
    if (bodyBuf.length > 0 && !Object.keys(hdrs).some((k) => k.toLowerCase() === 'content-length')) {
      hdrs['Content-Length'] = String(bodyBuf.length);
    }
    let reqText = `${method} ${pathAndQuery} HTTP/1.1\r\n`;
    for (const [k, v] of Object.entries(hdrs)) reqText += `${k}: ${v}\r\n`;
    reqText += '\r\n';

    const chunks: Buffer[] = [];
    let settled = false;
    const onAbort = () => fail(new Error('aborted'));
    const cleanupSignal = () => {
      if (signal) {
        try { signal.removeEventListener('abort', onAbort); } catch {}
      }
    };
    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanupSignal();
      try { tlsSock.destroy(); } catch {}
      reject(err);
    };
    const timer = setTimeout(() => {
      fail(new Error(`HTTPS request timeout (${url})`));
    }, timeoutMs);
    if (signal) signal.addEventListener('abort', onAbort, { once: true });

    const parseAndFinish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanupSignal();
      const raw = Buffer.concat(chunks);
      const sep = raw.indexOf('\r\n\r\n');
      if (sep === -1) {
        try { tlsSock.destroy(); } catch {}
        return reject(new Error('Malformed HTTP response'));
      }
      const head = raw.subarray(0, sep).toString('latin1').split('\r\n');
      const m = head[0].match(/^HTTP\/1\.[01]\s+(\d+)/);
      const status = m ? Number(m[1]) : 0;
      const respHeaders: Record<string, string> = {};
      for (const line of head.slice(1)) {
        const ci = line.indexOf(':');
        if (ci > 0) respHeaders[line.slice(0, ci).trim().toLowerCase()] = line.slice(ci + 1).trim();
      }
      let respBody: Buffer = raw.subarray(sep + 4);
      if ((respHeaders['transfer-encoding'] || '').toLowerCase().includes('chunked')) {
        const parts: Buffer[] = [];
        let p = 0;
        while (p < respBody.length) {
          const crlf = respBody.indexOf('\r\n', p);
          if (crlf === -1) break;
          const sz = parseInt(respBody.subarray(p, crlf).toString('latin1').split(';')[0].trim(), 16);
          if (!sz) break;
          parts.push(respBody.subarray(crlf + 2, crlf + 2 + sz));
          p = crlf + 2 + sz + 2;
        }
        respBody = Buffer.concat(parts);
      }
      if ((respHeaders['content-encoding'] || '').toLowerCase() === 'gzip') {
        try { respBody = gunzipSync(respBody); } catch {}
      }
      resolve({ status, headers: respHeaders, body: respBody, text: respBody.toString('utf8') });
    };

    tlsSock.on('data', (c: Buffer) => chunks.push(c));
    tlsSock.on('error', fail);
    tlsSock.on('end', parseAndFinish);
    tlsSock.on('close', () => {
      if (!settled) {
        if (chunks.length > 0) parseAndFinish();
        else fail(new Error(`HTTPS socket closed prematurely (${url})`));
      }
    });

    tlsSock.write(Buffer.from(reqText, 'latin1'));
    if (bodyBuf.length > 0) tlsSock.write(bodyBuf);
  });
}

/**
 * Open an HTTP/2 client session to a Google gRPC host strictly through the locked proxy bridge,
 * with HTTP/2 PING keepalive (matching Gemini.app GRPCIdleHandler) so proxies never silently drop idle streams.
 */
export async function connectH2ViaProxy(
  egress: Pick<LockedEgressHandle, 'proxyHost' | 'proxyPort'>,
  host = ROBIN_HOST,
  timeoutMs = 20000,
  { keepalive = true, signal = null }: ConnectH2Options = {},
): Promise<ManagedHttp2Session> {
  const tlsSock = await connectTlsViaProxy({
    proxyHost: egress.proxyHost,
    proxyPort: egress.proxyPort,
    targetHost: host,
    targetPort: 443,
    alpnProtocols: ['h2'],
    timeoutMs,
    signal,
  });
  return new Promise((resolve, reject) => {
    const client = http2.connect(`https://${host}`, {
      createConnection: () => tlsSock,
    }) as ManagedHttp2Session;
    let keepaliveTimer: ReturnType<typeof setInterval> | null = null;
    const stopKeepalive = () => {
      if (keepaliveTimer) {
        clearInterval(keepaliveTimer);
        keepaliveTimer = null;
      }
    };
    const startKeepalive = () => {
      if (!keepalive) return;
      keepaliveTimer = setInterval(() => {
        if (client.closed || client.destroyed) {
          stopKeepalive();
          return;
        }
        let pingDone = false;
        const pt = setTimeout(() => {
          if (!pingDone) {
            stopKeepalive();
            try { client.destroy(); } catch {}
          }
        }, H2_KEEPALIVE_TIMEOUT_MS);
        pt.unref?.();
        try {
          client.ping((err) => {
            pingDone = true;
            clearTimeout(pt);
            if (err) {
              stopKeepalive();
              try { client.destroy(); } catch {}
            }
          });
        } catch {
          pingDone = true;
          clearTimeout(pt);
          stopKeepalive();
        }
      }, H2_KEEPALIVE_INTERVAL_MS);
      keepaliveTimer.unref?.();
    };

    client.on('close', stopKeepalive);
    client.on('goaway', () => {
      stopKeepalive();
      client._goaway = true;
    });
    client.isUsable = () => !client.closed && !client.destroyed && !client._goaway && !client._errored;

    let settled = false;
    const onAbort = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      stopKeepalive();
      try { client.destroy(); } catch {}
      reject(new Error('aborted'));
    };
    const cleanupSignal = () => {
      if (signal) {
        try { signal.removeEventListener('abort', onAbort); } catch {}
      }
    };
    if (signal?.aborted) {
      stopKeepalive();
      try { client.destroy(); } catch {}
      return reject(new Error('aborted'));
    }
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanupSignal();
      stopKeepalive();
      try { client.destroy(); } catch {}
      reject(new Error(`HTTP/2 connect timeout to ${host}`));
    }, timeoutMs);
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    client.once('connect', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      cleanupSignal();
      startKeepalive();
      resolve(client);
    });
    client.on('close', () => {
      stopKeepalive();
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        cleanupSignal();
        reject(new Error(`HTTP/2 closed before connect to ${host}`));
      }
    });
    client.on('error', (err) => {
      client._errored = true;
      stopKeepalive();
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        cleanupSignal();
        reject(err);
      }
    });
  });
}

/** Execute a unary gRPC call (application/grpc) over an HTTP/2 session. */
export async function unaryGrpc(
  h2Client: http2.ClientHttp2Session,
  { path, payload, accessToken, apiKey, extraHeaders = {}, timeoutMs = 30000 }: UnaryGrpcOptions,
): Promise<UnaryGrpcResult> {
  const headers: http2.OutgoingHttpHeaders = {
    ':method': 'POST',
    ':path': path,
    'content-type': 'application/grpc',
    te: 'trailers',
    'user-agent': JANUS_USER_AGENT,
    'grpc-accept-encoding': 'identity,gzip',
    ...extraHeaders,
  };
  if (accessToken) headers.authorization = `Bearer ${accessToken}`;
  if (apiKey) headers['x-goog-api-key'] = apiKey;

  return new Promise((resolve, reject) => {
    const req = h2Client.request(headers);
    const parser = new GrpcFrameParser();
    const messages: Buffer[] = [];
    let responseHeaders: http2.IncomingHttpHeaders = {};
    let trailers: http2.IncomingHttpHeaders = {};
    const rawChunks: Buffer[] = [];

    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const httpStatus = Number(responseHeaders[':status'] || 0);
      const grpcStatus = trailers['grpc-status'] ?? responseHeaders['grpc-status'];
      const grpcMessage = trailers['grpc-message'] ?? responseHeaders['grpc-message'] ?? '';
      const rstCode = req.rstCode || 0;
      const raw = Buffer.concat(rawChunks);
      resolve({
        httpStatus,
        rstCode,
        grpcStatus: grpcStatus != null ? Number(grpcStatus) : null,
        grpcMessage: safeDecodeUri(grpcMessage),
        headers: responseHeaders,
        trailers,
        messages,
        payload: messages[0] || Buffer.alloc(0),
        raw,
      });
    };

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { req.close(http2.constants.NGHTTP2_CANCEL); } catch {}
      reject(new Error(`gRPC timeout on ${path} (${timeoutMs}ms)`));
    }, timeoutMs);

    req.on('response', (hdrs) => { responseHeaders = hdrs; });
    req.on('trailers', (trls) => { trailers = trls; });
    req.on('data', (chunk: Buffer) => {
      rawChunks.push(chunk);
      try {
        for (const msg of parser.push(chunk)) {
          const data = msg.compressed ? gunzipSync(msg.payload) : msg.payload;
          messages.push(data);
        }
      } catch (err) {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          try { req.close(http2.constants.NGHTTP2_CANCEL); } catch {}
          reject(err);
        }
      }
    });
    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    // Wait for `close` so late trailers frames (after DATA end) are always captured before resolving
    req.on('close', finish);

    req.end(grpcFrame(payload || Buffer.alloc(0)));
  });
}

/** Open a full-duplex bidirectional gRPC stream over an HTTP/2 session. */
export function openBidiGrpc(
  h2Client: http2.ClientHttp2Session,
  { path, accessToken, apiKey, extraHeaders = {} }: BidiGrpcOptions,
): BidiGrpcStream {
  const headers: http2.OutgoingHttpHeaders = {
    ':method': 'POST',
    ':path': path,
    'content-type': 'application/grpc',
    te: 'trailers',
    'user-agent': JANUS_USER_AGENT,
    'grpc-accept-encoding': 'identity,gzip',
    ...extraHeaders,
  };
  if (accessToken) headers.authorization = `Bearer ${accessToken}`;
  if (apiKey) headers['x-goog-api-key'] = apiKey;

  const stream = h2Client.request(headers);
  const parser = new GrpcFrameParser();
  let responseHeaders: http2.IncomingHttpHeaders = {};
  let trailers: http2.IncomingHttpHeaders = {};
  let ended = false;
  let cancelled = false;
  const handlers: {
    message: Array<(data: Buffer) => void>;
    headers: Array<(hdrs: http2.IncomingHttpHeaders) => void>;
    end: Array<(info: BidiGrpcEndInfo) => void>;
    error: Array<(err: Error) => void>;
  } = { message: [], headers: [], end: [], error: [] };

  const fireEnd = (override: { grpcStatus?: number | null; grpcMessage?: string } | null = null) => {
    if (ended) return;
    ended = true;
    const grpcStatus = override?.grpcStatus ?? trailers['grpc-status'] ?? responseHeaders['grpc-status'];
    const grpcMessage = override?.grpcMessage ?? trailers['grpc-message'] ?? responseHeaders['grpc-message'] ?? '';
    const info: BidiGrpcEndInfo = {
      httpStatus: Number(responseHeaders[':status'] || 0),
      grpcStatus: grpcStatus != null ? Number(grpcStatus) : (cancelled ? 1 : null),
      grpcMessage: safeDecodeUri(grpcMessage),
      headers: responseHeaders,
      trailers,
      cancelled,
    };
    for (const fn of handlers.end) {
      try { fn(info); } catch {}
    }
  };

  stream.on('response', (hdrs) => {
    responseHeaders = hdrs;
    for (const fn of handlers.headers) fn(hdrs);
  });
  stream.on('trailers', (trls) => { trailers = trls; });
  stream.on('data', (chunk: Buffer) => {
    if (cancelled || ended) return;
    try {
      for (const msg of parser.push(chunk)) {
        const data = msg.compressed ? gunzipSync(msg.payload) : msg.payload;
        for (const fn of handlers.message) fn(data);
      }
    } catch (err) {
      if (!ended) {
        ended = true;
        try { stream.close(http2.constants.NGHTTP2_CANCEL); } catch {}
        for (const fn of handlers.error) fn(err instanceof Error ? err : new Error(String(err)));
      }
    }
  });
  stream.on('error', (err) => {
    if (cancelled) { fireEnd({ grpcStatus: 1, grpcMessage: 'cancelled' }); return; }
    if (ended) return;
    ended = true;
    for (const fn of handlers.error) fn(err);
  });
  // Wait for `close` (not `end`) so late HTTP/2 trailers frames (`grpc-status`, `grpc-message`) are always captured.
  stream.on('close', () => fireEnd());

  return {
    send(payloadBuf) {
      if (ended || cancelled || stream.destroyed || stream.closed || stream.writableEnded) return;
      try { stream.write(grpcFrame(payloadBuf || Buffer.alloc(0))); } catch {}
    },
    halfClose() {
      if (ended || cancelled || stream.destroyed || stream.closed || stream.writableEnded) return;
      try { stream.end(); } catch {}
    },
    cancel() {
      cancelled = true;
      try { stream.close(http2.constants.NGHTTP2_CANCEL); } catch {}
      try { stream.destroy(); } catch {}
      queueMicrotask(() => fireEnd({ grpcStatus: 1, grpcMessage: 'cancelled' }));
    },
    onMessage(fn) { handlers.message.push(fn); return this; },
    onHeaders(fn) { handlers.headers.push(fn); return this; },
    onEnd(fn) { handlers.end.push(fn); return this; },
    onError(fn) { handlers.error.push(fn); return this; },
  };
}
