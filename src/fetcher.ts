import { createHash, randomBytes } from 'node:crypto';
import type { LookupAddress } from 'node:dns';
import dns from 'node:dns/promises';
import fs from 'node:fs/promises';
import type { ClientRequest, IncomingMessage } from 'node:http';
import https from 'node:https';
import net from 'node:net';
import path from 'node:path';
import type { Readable, Transform } from 'node:stream';
import zlib from 'node:zlib';
import {
  resolveCacheDir,
  type Config,
  type DbEngine,
  type DocBook,
  type IpFamily,
} from './config.js';
import { extractHtmlLinks, renderHtmlToMarkdown, renderVastdataDocJson } from './html.js';

export const MAX_RESPONSE_BYTES = 2 * 1024 * 1024; // 2 MB
export const MAX_REDIRECTS = 5;
export const MAX_OUTPUT_CHARS = 5600;
const MAX_SECTION_CHARS = 4600;
const HOUR_MS = 3_600_000;

export interface LookupParams {
  engine: DbEngine;
  query: string;
  version?: string;
  book?: DocBook;
  directUrl?: string;
}

export interface DnsAddress {
  address: string;
  family: number;
}

export type HttpsRequestFn = (
  options: https.RequestOptions,
  callback: (res: IncomingMessage) => void,
) => ClientRequest;

export interface FetcherDeps {
  fetchImpl?: typeof fetch;
  httpsRequestImpl?: HttpsRequestFn;
  dnsLookup?: (hostname: string) => Promise<DnsAddress[]>;
  now?: () => number;
}

interface CacheRecord {
  url: string;
  contentType: string;
  body: string;
  fetchedAt: number;
}

interface FetchResult {
  url: string;
  contentType: string;
  body: string;
  fromCache: boolean;
}

interface LinkEntry {
  url: string;
  title: string;
}

interface MariaDbDocEntry {
  title: string;
  url: string;
  description: string;
}

const STOP_WORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'into', 'how', 'why',
  'what', 'when', 'where', 'are', 'was', 'were', 'not', 'but', 'can', 'use',
  'using', 'sql', 'error', 'database', 'oracle', 'mysql', 'mariadb', 'postgres',
  'postgresql',
]);

const ERROR_CODE_RE = /\b(ORA|TNS|RMAN|CRS|PRCR|PROC|CLSR|CLS|ASM|PLS|SQL|KUP|IMP|EXP|LPX|SP2)-(\d{3,6})\b/i;

function parseIpv4ToInt(ip: string): number | undefined {
  const parts = ip.split('.');
  if (parts.length !== 4) return undefined;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return undefined;
    const n = Number(part);
    if (n < 0 || n > 255) return undefined;
    value = ((value << 8) | n) >>> 0;
  }
  return value;
}

function isPrivateIpv4(ip: string): boolean {
  const n = parseIpv4ToInt(ip);
  if (n === undefined) return true;
  // 0.0.0.0/8 (unspecified / this network)
  if (((n & 0xff000000) >>> 0) === 0x00000000) return true;
  // 10.0.0.0/8 (private)
  if (((n & 0xff000000) >>> 0) === 0x0a000000) return true;
  // 100.64.0.0/10 (carrier-grade NAT)
  if (((n & 0xffc00000) >>> 0) === 0x64400000) return true;
  // 127.0.0.0/8 (loopback)
  if (((n & 0xff000000) >>> 0) === 0x7f000000) return true;
  // 169.254.0.0/16 (link-local / cloud metadata)
  if (((n & 0xffff0000) >>> 0) === 0xa9fe0000) return true;
  // 172.16.0.0/12 (private)
  if (((n & 0xfff00000) >>> 0) === 0xac100000) return true;
  // 192.0.0.0/24 (IETF protocol assignments)
  if (((n & 0xffffff00) >>> 0) === 0xc0000000) return true;
  // 192.168.0.0/16 (private)
  if (((n & 0xffff0000) >>> 0) === 0xc0a80000) return true;
  // 198.18.0.0/15 (benchmarking)
  if (((n & 0xfffe0000) >>> 0) === 0xc6120000) return true;
  // 224.0.0.0/4 (multicast) and 240.0.0.0/4 (reserved)
  if (((n & 0xe0000000) >>> 0) === 0xe0000000) return true;
  return false;
}

function expandIpv6(ip: string): number[] | undefined {
  const zoneIdx = ip.indexOf('%');
  const clean = zoneIdx === -1 ? ip : ip.slice(0, zoneIdx);
  let normalized = clean.toLowerCase();

  // Convert trailing dotted-quad IPv4 (e.g., ::ffff:127.0.0.1) to two hex groups
  const lastColon = normalized.lastIndexOf(':');
  if (lastColon !== -1 && normalized.includes('.')) {
    const tail = normalized.slice(lastColon + 1);
    const ipv4Int = parseIpv4ToInt(tail);
    if (ipv4Int === undefined) return undefined;
    const hi = ((ipv4Int >>> 16) & 0xffff).toString(16);
    const lo = (ipv4Int & 0xffff).toString(16);
    normalized = `${normalized.slice(0, lastColon + 1)}${hi}:${lo}`;
  }

  const halves = normalized.split('::');
  if (halves.length > 2) return undefined;
  const left = halves[0] ? halves[0].split(':').filter(Boolean) : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':').filter(Boolean) : [];
  const missing = 8 - (left.length + right.length);
  if (halves.length === 1 && missing !== 0) return undefined;
  if (halves.length === 2 && missing < 0) return undefined;
  const groups = [...left, ...Array<string>(Math.max(0, missing)).fill('0'), ...right];
  if (groups.length !== 8) return undefined;

  const nums: number[] = [];
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/.test(g)) return undefined;
    nums.push(Number.parseInt(g, 16));
  }
  return nums;
}

export function isPrivateOrReservedIp(ip: string): boolean {
  const trimmed = ip.trim().replace(/^\[|\]$/g, '');
  const version = net.isIP(trimmed);
  if (version === 4) {
    return isPrivateIpv4(trimmed);
  }
  if (version === 6) {
    const g = expandIpv6(trimmed);
    if (!g) return true;
    // All zeros (::) or loopback (::1)
    const firstSevenZero =
      g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0 && g[6] === 0;
    if (firstSevenZero && (g[7] === 0 || g[7] === 1)) return true;
    // IPv4-mapped (::ffff:0:0/96) or IPv4-compatible (::/96)
    const firstFiveZero = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0;
    if (firstFiveZero && (g[5] === 0xffff || g[5] === 0)) {
      const hi = g[6] ?? 0;
      const lo = g[7] ?? 0;
      const mapped = `${(hi >>> 8) & 0xff}.${hi & 0xff}.${(lo >>> 8) & 0xff}.${lo & 0xff}`;
      return isPrivateIpv4(mapped);
    }
    const g0 = g[0] ?? 0;
    // fc00::/7 (unique local)
    if ((g0 & 0xfe00) === 0xfc00) return true;
    // fe80::/10 (link-local)
    if ((g0 & 0xffc0) === 0xfe80) return true;
    // ff00::/8 (multicast)
    if ((g0 & 0xff00) === 0xff00) return true;
    // 2001:db8::/32 (documentation)
    if (g0 === 0x2001 && g[1] === 0x0db8) return true;
    return false;
  }
  return true;
}

export function validateOfficialUrl(rawUrl: string, allowedDomains: readonly string[]): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`Invalid URL: "${rawUrl}"`);
  }
  if (parsed.protocol !== 'https:') {
    throw new Error(`Blocked non-HTTPS URL protocol: "${parsed.protocol}"`);
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new Error('Blocked URL containing embedded credentials');
  }
  const hostname = parsed.hostname.toLowerCase().replace(/\.$/, '');
  if (
    hostname === '' ||
    hostname === 'localhost' ||
    hostname.endsWith('.local') ||
    hostname.endsWith('.internal')
  ) {
    throw new Error(`Blocked local/internal hostname: "${hostname}"`);
  }
  const unbracketed = hostname.replace(/^\[|\]$/g, '');
  if (net.isIP(unbracketed) !== 0) {
    throw new Error(`Blocked IP literal hostname: "${hostname}"`);
  }
  const allowedSet = new Set(allowedDomains.map((d) => d.toLowerCase().replace(/\.$/, '')));
  if (!allowedSet.has(hostname)) {
    throw new Error(`Blocked non-whitelisted domain: "${hostname}"`);
  }
  return parsed;
}

async function assertHostnameNotPrivate(
  hostname: string,
  deps: FetcherDeps,
): Promise<DnsAddress[]> {
  const resolver =
    deps.dnsLookup ??
    (async (host: string): Promise<DnsAddress[]> => {
      const results = await dns.lookup(host, { all: true, verbatim: true });
      return results.map((r) => ({ address: r.address, family: r.family }));
    });
  const addresses = await resolver(hostname);
  if (addresses.length === 0) {
    throw new Error(`DNS resolution returned no addresses for "${hostname}"`);
  }
  for (const entry of addresses) {
    if (isPrivateOrReservedIp(entry.address)) {
      throw new Error(`Blocked SSRF target IP ${entry.address} resolved from "${hostname}"`);
    }
  }
  return addresses;
}

const RETRYABLE_CONNECT_CODES = new Set([
  'ENETUNREACH',
  'EHOSTUNREACH',
  'ECONNREFUSED',
  'ETIMEDOUT',
  'ECONNRESET',
  'EPIPE',
  'EAI_AGAIN',
]);

function extractErrorCode(err: unknown): string | undefined {
  if (!err || typeof err !== 'object') return undefined;
  const record = err as { code?: unknown; cause?: unknown };
  if (typeof record.code === 'string') return record.code;
  if (record.cause && typeof record.cause === 'object') {
    const causeCode = (record.cause as { code?: unknown }).code;
    if (typeof causeCode === 'string') return causeCode;
  }
  return undefined;
}

export function selectConnectAddresses(
  addresses: readonly DnsAddress[],
  ipFamily: IpFamily,
): DnsAddress[] {
  const ipv4 = addresses.filter((a) => a.family === 4);
  const ipv6 = addresses.filter((a) => a.family === 6);

  if (ipFamily === 'ipv4') {
    if (ipv4.length === 0) {
      throw new Error('No IPv4 addresses available (ipFamily="ipv4")');
    }
    return ipv4.slice(0, 3);
  }
  if (ipFamily === 'ipv6') {
    if (ipv6.length === 0) {
      throw new Error('No IPv6 addresses available (ipFamily="ipv6")');
    }
    return ipv6.slice(0, 3);
  }
  // auto: strictly prefer validated IPv4 first (up to 2 IPv4 + 1 IPv6 fallback, capped at 3)
  if (ipv4.length === 0) {
    return ipv6.slice(0, 3);
  }
  return [...ipv4.slice(0, 2), ...ipv6.slice(0, 1)];
}

interface HttpResponseData {
  status: number;
  statusText: string;
  location: string | undefined;
  contentType: string;
  body: string;
}

function createHeaderString(value: string | string[] | undefined): string | undefined {
  if (typeof value === 'string') return value;
  if (Array.isArray(value) && value.length > 0) return value[0];
  return undefined;
}

function readNodeStreamWithLimit(
  res: IncomingMessage,
  req: ClientRequest,
  maxBytes: number,
): Promise<string> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const fail = (err: Error, decoder?: Transform) => {
      if (settled) return;
      settled = true;
      decoder?.destroy();
      res.destroy();
      req.destroy();
      reject(err);
    };

    const contentLengthHeader = createHeaderString(res.headers['content-length']);
    if (contentLengthHeader) {
      const declared = Number.parseInt(contentLengthHeader, 10);
      if (Number.isFinite(declared) && declared > maxBytes) {
        fail(new Error(`Response exceeds maximum allowed size (${declared} > ${maxBytes} bytes)`));
        return;
      }
    }

    let rawBytes = 0;
    const encoding = (createHeaderString(res.headers['content-encoding']) ?? '')
      .trim()
      .toLowerCase();

    let decoder: Transform | undefined;
    if (encoding === 'gzip' || encoding === 'x-gzip') {
      decoder = zlib.createGunzip();
    } else if (encoding === 'deflate') {
      decoder = zlib.createInflate();
    } else if (encoding === 'br') {
      decoder = zlib.createBrotliDecompress();
    } else if (encoding !== '' && encoding !== 'identity') {
      fail(new Error(`Unsupported content-encoding: "${encoding}"`));
      return;
    }

    const chunks: Buffer[] = [];
    let decodedBytes = 0;

    res.on('data', (chunk: Buffer | string) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      rawBytes += buf.byteLength;
      if (rawBytes > maxBytes) {
        fail(new Error(`Response exceeds maximum allowed size (> ${maxBytes} bytes)`), decoder);
      }
    });

    res.on('error', (err) => {
      fail(err instanceof Error ? err : new Error(String(err)), decoder);
    });

    const target: Readable = decoder ?? res;
    if (decoder) {
      res.pipe(decoder);
    }

    target.on('data', (chunk: Buffer | string) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      decodedBytes += buf.byteLength;
      if (decodedBytes > maxBytes) {
        fail(new Error(`Response exceeds maximum allowed size (> ${maxBytes} bytes)`), decoder);
        return;
      }
      chunks.push(buf);
    });

    target.on('error', (err) => {
      fail(err instanceof Error ? err : new Error(String(err)), decoder);
    });

    target.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks, decodedBytes).toString('utf8'));
    });
  });
}

function httpsRequestOnce(
  url: URL,
  candidate: DnsAddress,
  signal: AbortSignal,
  requestFn: HttpsRequestFn,
): Promise<HttpResponseData> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finishResolve = (data: HttpResponseData) => {
      if (settled) return;
      settled = true;
      resolve(data);
    };
    const finishReject = (err: unknown) => {
      if (settled) return;
      settled = true;
      reject(err instanceof Error ? err : new Error(String(err)));
    };

    const pinnedLookup = (
      _hostname: string,
      opts:
        | { all?: boolean }
        | ((err: NodeJS.ErrnoException | null, address: string, family: number) => void),
      callback?: (
        err: NodeJS.ErrnoException | null,
        address: string | LookupAddress[],
        family?: number,
      ) => void,
    ) => {
      if (typeof opts === 'function') {
        opts(null, candidate.address, candidate.family);
        return;
      }
      if (opts?.all) {
        callback?.(null, [{ address: candidate.address, family: candidate.family }]);
      } else {
        callback?.(null, candidate.address, candidate.family);
      }
    };

    const requestOptions: https.RequestOptions & { autoSelectFamily: boolean } = {
      hostname: url.hostname,
      port: url.port ? Number(url.port) : 443,
      path: `${url.pathname}${url.search}`,
      method: 'GET',
      servername: url.hostname,
      agent: false,
      autoSelectFamily: false,
      signal,
      lookup: pinnedLookup as https.RequestOptions['lookup'],
      headers: {
        'User-Agent': 'dsh-plugin-db-advisor/0.1.4 (+https://docs.oracle.com)',
        Accept: 'text/html,text/markdown,text/plain;q=0.9,*/*;q=0.1',
        'Accept-Encoding': 'gzip, deflate, br',
      },
    };

    let req: ClientRequest;
    try {
      req = requestFn(requestOptions, (res) => {
        const status = res.statusCode ?? 0;
        const statusText = res.statusMessage ?? '';
        const location = createHeaderString(res.headers.location);
        const contentType = createHeaderString(res.headers['content-type']) ?? 'text/html';

        if (status >= 300 && status < 400) {
          res.resume();
          finishResolve({ status, statusText, location, contentType, body: '' });
          return;
        }

        if (status < 200 || status >= 300) {
          res.resume();
          finishResolve({ status, statusText, location, contentType, body: '' });
          return;
        }

        readNodeStreamWithLimit(res, req, MAX_RESPONSE_BYTES)
          .then((body) => finishResolve({ status, statusText, location, contentType, body }))
          .catch(finishReject);
      });
    } catch (err) {
      finishReject(err);
      return;
    }

    req.on('error', finishReject);
    req.end();
  });
}

async function httpsRequestWithFallback(
  url: URL,
  candidates: readonly DnsAddress[],
  signal: AbortSignal,
  requestFn: HttpsRequestFn,
): Promise<HttpResponseData> {
  let lastError: unknown;
  for (let i = 0; i < candidates.length; i += 1) {
    const candidate = candidates[i]!;
    try {
      return await httpsRequestOnce(url, candidate, signal, requestFn);
    } catch (err) {
      lastError = err;
      const code = extractErrorCode(err);
      const canRetry =
        i < candidates.length - 1 &&
        !signal.aborted &&
        code !== undefined &&
        RETRYABLE_CONNECT_CODES.has(code);
      if (!canRetry) {
        throw err;
      }
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

function combineSignals(callerSignal: AbortSignal | undefined, timeoutMs: number): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  if (!callerSignal) return timeoutSignal;
  return AbortSignal.any([callerSignal, timeoutSignal]);
}

function cacheFilePath(cacheDir: string, tier: 'index' | 'page', url: string): string {
  const hash = createHash('sha256').update(url).digest('hex');
  return path.join(resolveCacheDir(cacheDir), tier, `${hash}.json`);
}

async function readCache(
  cacheDir: string,
  tier: 'index' | 'page',
  url: string,
  ttlHours: number,
  nowMs: number,
): Promise<CacheRecord | undefined> {
  try {
    const file = cacheFilePath(cacheDir, tier, url);
    const raw = await fs.readFile(file, 'utf8');
    const parsed = JSON.parse(raw) as Partial<CacheRecord>;
    if (
      typeof parsed.body !== 'string' ||
      typeof parsed.url !== 'string' ||
      typeof parsed.contentType !== 'string' ||
      typeof parsed.fetchedAt !== 'number'
    ) {
      return undefined;
    }
    const maxAgeMs = ttlHours * HOUR_MS;
    if (nowMs - parsed.fetchedAt > maxAgeMs) {
      return undefined;
    }
    return parsed as CacheRecord;
  } catch {
    return undefined;
  }
}

async function writeCache(
  cacheDir: string,
  tier: 'index' | 'page',
  record: CacheRecord,
): Promise<void> {
  try {
    const file = cacheFilePath(cacheDir, tier, record.url);
    const dir = path.dirname(file);
    await fs.mkdir(dir, { recursive: true });
    const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(record), 'utf8');
    await fs.rename(tmp, file);
  } catch {
    // Disk cache failures must never abort documentation lookups.
  }
}

async function readBodyWithLimit(response: Response, maxBytes: number): Promise<string> {
  const contentLengthHeader = response.headers.get('content-length');
  if (contentLengthHeader) {
    const declared = Number.parseInt(contentLengthHeader, 10);
    if (Number.isFinite(declared) && declared > maxBytes) {
      await response.body?.cancel().catch(() => {});
      throw new Error(`Response exceeds maximum allowed size (${declared} > ${maxBytes} bytes)`);
    }
  }
  if (!response.body) {
    const text = await response.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) {
      throw new Error(`Response exceeds maximum allowed size (> ${maxBytes} bytes)`);
    }
    return text;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(`Response exceeds maximum allowed size (> ${maxBytes} bytes)`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  return Buffer.concat(chunks, total).toString('utf8');
}

async function fetchOfficialText(
  rawUrl: string,
  tier: 'index' | 'page',
  config: Config,
  callerSignal: AbortSignal | undefined,
  deps: FetcherDeps,
  options: { skipCache?: boolean } = {},
): Promise<FetchResult> {
  const initialUrl = validateOfficialUrl(rawUrl, config.allowedDomains);
  const ttlHours = tier === 'index' ? config.indexTtlHours : config.pageTtlHours;
  const nowFn = deps.now ?? Date.now;
  const fetchFn = deps.fetchImpl;
  const httpsRequestFn = deps.httpsRequestImpl ?? https.request;

  if (!options.skipCache) {
    const cached = await readCache(config.cacheDir, tier, initialUrl.href, ttlHours, nowFn());
    if (cached) {
      return {
        url: cached.url,
        contentType: cached.contentType,
        body: cached.body,
        fromCache: true,
      };
    }
  }

  let currentUrl = initialUrl;
  const signal = combineSignals(callerSignal, config.timeoutMs);

  for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
    const validatedAddresses = await assertHostnameNotPrivate(currentUrl.hostname, deps);

    let status: number;
    let statusText: string;
    let location: string | undefined;
    let contentType: string;
    let body: string;

    if (fetchFn) {
      const response = await fetchFn(currentUrl.href, {
        method: 'GET',
        redirect: 'manual',
        signal,
        headers: {
          'User-Agent': 'dsh-plugin-db-advisor/0.1.4 (+https://docs.oracle.com)',
          Accept: 'text/html,text/markdown,text/plain;q=0.9,*/*;q=0.1',
        },
      });
      status = response.status;
      statusText = response.statusText;
      location = response.headers.get('location') ?? undefined;
      contentType = response.headers.get('content-type') ?? 'text/html';

      if (status >= 300 && status < 400) {
        await response.body?.cancel().catch(() => {});
        body = '';
      } else if (!response.ok) {
        await response.body?.cancel().catch(() => {});
        body = '';
      } else {
        body = await readBodyWithLimit(response, MAX_RESPONSE_BYTES);
      }
    } else {
      const candidates = selectConnectAddresses(validatedAddresses, config.ipFamily);
      const res = await httpsRequestWithFallback(currentUrl, candidates, signal, httpsRequestFn);
      status = res.status;
      statusText = res.statusText;
      location = res.location;
      contentType = res.contentType;
      body = res.body;
    }

    if (status >= 300 && status < 400) {
      if (!location) {
        throw new Error(`HTTP ${status} redirect without Location header from ${currentUrl.href}`);
      }
      if (hop === MAX_REDIRECTS) {
        throw new Error(`Exceeded maximum redirect count (${MAX_REDIRECTS}) from ${initialUrl.href}`);
      }
      const nextRaw = new URL(location, currentUrl).href;
      currentUrl = validateOfficialUrl(nextRaw, config.allowedDomains);
      continue;
    }

    if (status < 200 || status >= 300) {
      throw new Error(`HTTP ${status} ${statusText} for ${currentUrl.href}`);
    }

    const fetchedAt = nowFn();

    if (!options.skipCache) {
      const record: CacheRecord = {
        url: currentUrl.href,
        contentType,
        body,
        fetchedAt,
      };
      await writeCache(config.cacheDir, tier, record);
      if (currentUrl.href !== initialUrl.href) {
        await writeCache(config.cacheDir, tier, { ...record, url: initialUrl.href });
      }
    }

    return {
      url: currentUrl.href,
      contentType,
      body,
      fromCache: false,
    };
  }

  throw new Error(`Exceeded maximum redirect count (${MAX_REDIRECTS}) from ${initialUrl.href}`);
}

function tokenizeQuery(query: string): string[] {
  const unique: string[] = [];
  const push = (token: string) => {
    if (token && !STOP_WORDS.has(token) && !unique.includes(token)) {
      unique.push(token);
    }
  };

  // ASCII words / error codes / identifiers
  const asciiMatches = query.toLowerCase().match(/[a-z0-9][a-z0-9_-]*/g) ?? [];
  for (const t of asciiMatches) {
    if (t.length >= 2) {
      push(t);
      for (const part of t.split(/[_-]+/)) {
        if (part.length >= 2) push(part);
      }
    }
  }

  // CJK runs and overlapping bigrams for Chinese official docs (Vastbase G100 / exBase)
  const cjkRuns = query.match(/[\u4e00-\u9fff]{2,}/g) ?? [];
  for (const run of cjkRuns) {
    push(run);
    if (run.length > 2) {
      for (let i = 0; i <= run.length - 2; i += 1) {
        push(run.slice(i, i + 2));
      }
    }
  }

  return unique;
}

export function scoreTextMatch(text: string, query: string): number {
  const haystack = text.toLowerCase();
  const qLower = query.trim().toLowerCase();
  if (!haystack || !qLower) return 0;

  let score = 0;
  if (haystack.includes(qLower)) {
    score += 20;
  }
  const tokens = tokenizeQuery(query);
  for (const token of tokens) {
    if (haystack.includes(token)) {
      score += token.length >= 5 ? 5 : 3;
      const wordBoundary = new RegExp(`\\b${escapeRegExp(token)}\\b`, 'i');
      if (wordBoundary.test(text)) {
        score += 2;
      }
    }
  }
  return score;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function cleanWhitespace(text: string): string {
  return text
    .replace(/\r\n/g, '\n')
    .replace(/\u00a0/g, ' ')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function htmlToMarkdown(html: string, engine: DbEngine): string {
  return cleanWhitespace(renderHtmlToMarkdown(html, engine));
}

function formatContentToMarkdown(result: FetchResult, engine: DbEngine): string {
  const ct = result.contentType.toLowerCase();
  if (
    ct.includes('text/markdown') ||
    ct.includes('text/plain') ||
    result.url.toLowerCase().endsWith('.md')
  ) {
    return cleanWhitespace(result.body);
  }
  return htmlToMarkdown(result.body, engine);
}

export function sliceMarkdownByQuery(
  markdown: string,
  query: string,
  maxChars = MAX_SECTION_CHARS,
): string {
  const cleaned = cleanWhitespace(markdown);
  if (cleaned.length <= maxChars) return cleaned;

  const lines = cleaned.split('\n');
  const sections: string[] = [];
  let current: string[] = [];
  for (const line of lines) {
    if (/^#{1,4}\s+/.test(line) && current.length > 0) {
      sections.push(current.join('\n').trim());
      current = [line];
    } else {
      current.push(line);
    }
  }
  if (current.length > 0) sections.push(current.join('\n').trim());

  if (sections.length <= 1) {
    const idx = cleaned.toLowerCase().indexOf(query.trim().toLowerCase());
    if (idx === -1) return `${cleaned.slice(0, maxChars - 30)}\n\n...(内容已截断)`;
    const start = Math.max(0, idx - Math.floor(maxChars * 0.25));
    const end = Math.min(cleaned.length, start + maxChars - 30);
    const prefix = start > 0 ? '...(前略)\n\n' : '';
    const suffix = end < cleaned.length ? '\n\n...(内容已截断)' : '';
    return `${prefix}${cleaned.slice(start, end)}${suffix}`;
  }

  const scored = sections
    .map((text, index) => ({
      text,
      index,
      score: scoreTextMatch(text, query) + (index === 0 ? 1 : 0),
    }))
    .sort((a, b) => b.score - a.score || a.index - b.index);

  const selected: { index: number; text: string }[] = [];
  let used = 0;
  for (const sec of scored) {
    if (sec.score === 0 && selected.length > 0) continue;
    const needed = sec.text.length + (selected.length > 0 ? 8 : 0);
    if (used + needed <= maxChars) {
      selected.push({ index: sec.index, text: sec.text });
      used += needed;
    } else if (selected.length === 0) {
      selected.push({
        index: sec.index,
        text: `${sec.text.slice(0, Math.max(200, maxChars - 30))}\n\n...(内容已截断)`,
      });
      used = maxChars;
      break;
    }
  }

  if (selected.length === 0) {
    return `${cleaned.slice(0, maxChars - 30)}\n\n...(内容已截断)`;
  }

  selected.sort((a, b) => a.index - b.index);
  return selected.map((s) => s.text).join('\n\n---\n\n');
}

function normalizeOracleVersion(version: string): string {
  const m = version.trim().match(/^(\d{2})/);
  return m?.[1] ?? version.trim();
}

function normalizeMajorVersion(version: string): string {
  const m = version.trim().match(/^(\d+)/);
  return m?.[1] ?? version.trim();
}

function parseOracleErrorCode(query: string): { prefix: string; num: number; code: string } | undefined {
  const match = query.match(ERROR_CODE_RE);
  if (!match || !match[1] || !match[2]) return undefined;
  const prefix = match[1].toUpperCase();
  const numStr = match[2];
  return {
    prefix,
    num: Number.parseInt(numStr, 10),
    code: `${prefix}-${numStr}`,
  };
}

export function extractOracleErrorSection(htmlOrText: string, errorCode: string): string | undefined {
  const normalizedCode = errorCode.trim().toUpperCase();
  const plain = htmlOrText.includes('<') ? htmlToMarkdown(htmlOrText, 'oracle') : cleanWhitespace(htmlOrText);

  const codePattern = new RegExp(`(?:^|\\n)\\s*(?:#+\\s*|\\*{0,2})${escapeRegExp(normalizedCode)}\\b`, 'i');
  const startMatch = codePattern.exec(plain);
  if (!startMatch) return undefined;

  const startOffset = startMatch.index === 0 ? 0 : startMatch.index + (plain[startMatch.index] === '\n' ? 1 : 0);
  const tail = plain.slice(startOffset);

  // Stop at the next error code heading (same or another Oracle facility prefix).
  const nextErrorRe = /\n\s*(?:#+\s*|\*{0,2})(?:ORA|TNS|RMAN|CRS|PRCR|PROC|CLSR|CLS|ASM|PLS|SQL|KUP|IMP|EXP|LPX|SP2)-\d{3,6}\b/gi;
  nextErrorRe.lastIndex = normalizedCode.length + 1;
  const nextMatch = nextErrorRe.exec(tail);
  const section = nextMatch ? tail.slice(0, nextMatch.index) : tail;
  const trimmed = section.trim();
  return trimmed.length > 0 ? trimmed.slice(0, MAX_SECTION_CHARS) : undefined;
}

function parseRangeFromLinkText(prefix: string, text: string): { start: number; end: number } | undefined {
  const rangeRe = new RegExp(`\\b${escapeRegExp(prefix)}-(\\d+)\\s+(?:to|-)\\s+${escapeRegExp(prefix)}-(\\d+)\\b`, 'i');
  const match = text.match(rangeRe);
  if (match && match[1] && match[2]) {
    return {
      start: Number.parseInt(match[1], 10),
      end: Number.parseInt(match[2], 10),
    };
  }
  const compactRe = new RegExp(`\\b${escapeRegExp(prefix)}-(\\d+)\\s*(?:to|–|—|-)\\s*(\\d+)\\b`, 'i');
  const compact = text.match(compactRe);
  if (compact && compact[1] && compact[2]) {
    return {
      start: Number.parseInt(compact[1], 10),
      end: Number.parseInt(compact[2], 10),
    };
  }
  return undefined;
}

function extractLinks(html: string, baseUrl: string, allowedDomains: readonly string[]): LinkEntry[] {
  const entries: LinkEntry[] = [];
  const seen = new Set<string>();
  for (const { href, title } of extractHtmlLinks(html)) {
    if (
      href.startsWith('#') ||
      href.toLowerCase().startsWith('javascript:') ||
      href.toLowerCase().startsWith('mailto:')
    ) {
      continue;
    }
    let resolved: URL;
    try {
      resolved = new URL(href, baseUrl);
      resolved.hash = '';
      validateOfficialUrl(resolved.href, allowedDomains);
    } catch {
      continue;
    }
    if (seen.has(resolved.href)) continue;
    seen.add(resolved.href);
    entries.push({ url: resolved.href, title });
  }
  return entries;
}

export function parseMariaDbLlmsTxt(content: string, allowedDomains: readonly string[]): MariaDbDocEntry[] {
  const entries: MariaDbDocEntry[] = [];
  const seen = new Set<string>();
  const lineRe = /^\s*[-*]\s*\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)(?:\s*:\s*(.*))?$/;
  for (const rawLine of content.split(/\r?\n/)) {
    const match = rawLine.match(lineRe);
    if (!match || !match[1] || !match[2]) continue;
    const title = match[1].trim();
    const url = match[2].trim();
    const description = (match[3] ?? '').trim();
    try {
      const validated = validateOfficialUrl(url, allowedDomains);
      if (seen.has(validated.href)) continue;
      seen.add(validated.href);
      entries.push({ title, url: validated.href, description });
    } catch {
      // Ignore any external or non-whitelisted links inside llms.txt.
    }
  }
  return entries;
}

function truncateFinalOutput(text: string): string {
  const trimmed = text.trim();
  if (trimmed.length <= MAX_OUTPUT_CHARS) return trimmed;
  return `${trimmed.slice(0, MAX_OUTPUT_CHARS - 28)}\n\n...(输出已按上限截断)`;
}

function formatFallback(params: LookupParams, reason: string, attemptedUrl?: string): string {
  const lines = [
    `[db_official_doc_lookup] 未能实时获取匹配的官方文档原文。`,
    `- 引擎: ${params.engine}`,
    `- 检索词: ${params.query}`,
  ];
  if (params.version) lines.push(`- 版本: ${params.version}`);
  if (params.book) lines.push(`- 手册: ${params.book}`);
  if (attemptedUrl) lines.push(`- 尝试地址: ${attemptedUrl}`);
  lines.push(`- 原因: ${reason}`);
  lines.push('');
  lines.push('请按降级规范在回复开头声明未能实时拉取官方文档原文，严禁伪造链接或原文措辞。');
  return lines.join('\n');
}

function isCallerAbortError(error: unknown, callerSignal: AbortSignal | undefined): boolean {
  if (!callerSignal?.aborted) return false;
  if (error instanceof Error && error.name === 'AbortError') return true;
  return true;
}

async function fetchOracleToc(
  version: string,
  book: string,
  config: Config,
  callerSignal: AbortSignal | undefined,
  deps: FetcherDeps,
): Promise<FetchResult> {
  const base = `https://docs.oracle.com/en/database/oracle/oracle-database/${encodeURIComponent(version)}/${encodeURIComponent(book)}/`;
  try {
    return await fetchOfficialText(`${base}toc.htm`, 'index', config, callerSignal, deps);
  } catch (err) {
    if (isCallerAbortError(err, callerSignal)) throw err;
    return await fetchOfficialText(`${base}index.html`, 'index', config, callerSignal, deps);
  }
}

async function lookupOracle(
  params: LookupParams,
  version: string,
  config: Config,
  callerSignal: AbortSignal | undefined,
  deps: FetcherDeps,
): Promise<string> {
  const oracleVer = normalizeOracleVersion(version);
  const errorInfo = parseOracleErrorCode(params.query);
  const book =
    params.book && params.book !== 'vastbaseg100' && params.book !== 'exbase'
      ? params.book
      : errorInfo
        ? 'errmg'
        : 'sqlrf';
  const toc = await fetchOracleToc(oracleVer, book, config, callerSignal, deps);
  const links = extractLinks(toc.body, toc.url, config.allowedDomains);

  if (book === 'errmg' && errorInfo) {
    const rangeCandidates = links.filter((link) => {
      const range = parseRangeFromLinkText(errorInfo.prefix, link.title);
      return range !== undefined && errorInfo.num >= range.start && errorInfo.num <= range.end;
    });

    for (const candidate of rangeCandidates.slice(0, 2)) {
      const page = await fetchOfficialText(candidate.url, 'page', config, callerSignal, deps);
      const section = extractOracleErrorSection(page.body, errorInfo.code);
      if (section) {
        return truncateFinalOutput(
          [
            `来源: ${page.url}${page.fromCache ? ' (cache)' : ''}`,
            `手册: oracle ${oracleVer} / ${book}`,
            `命中错误码: ${errorInfo.code}`,
            '',
            section,
          ].join('\n'),
        );
      }
    }
  }

  const scored = links
    .filter((link) => !/\/(toc\.htm|index\.html?)$/i.test(link.url))
    .map((link) => ({
      link,
      score: scoreTextMatch(link.title, params.query) + Math.floor(scoreTextMatch(link.url, params.query) / 2),
    }))
    .filter((item) => item.score > 0)
    .sort((a, b) => b.score - a.score);

  if (scored.length === 0) {
    return formatFallback(params, `Oracle ${oracleVer}/${book} 目录中未命中相关章节`, toc.url);
  }

  const top = scored.slice(0, 2);
  const perDocBudget = top.length === 2 ? Math.floor(MAX_SECTION_CHARS / 2) : MAX_SECTION_CHARS;
  const blocks: string[] = [];

  for (const item of top) {
    try {
      const page = await fetchOfficialText(item.link.url, 'page', config, callerSignal, deps);
      const md = formatContentToMarkdown(page, 'oracle');
      const slice =
        book === 'errmg' && errorInfo
          ? extractOracleErrorSection(md, errorInfo.code) ?? sliceMarkdownByQuery(md, params.query, perDocBudget)
          : sliceMarkdownByQuery(md, params.query, perDocBudget);
      blocks.push(
        [
          `### ${item.link.title}`,
          `来源: ${page.url}${page.fromCache ? ' (cache)' : ''}`,
          '',
          slice,
        ].join('\n'),
      );
    } catch (err) {
      if (isCallerAbortError(err, callerSignal)) throw err;
    }
  }

  if (blocks.length === 0) {
    return formatFallback(params, `Oracle ${oracleVer}/${book} 候选页面抓取失败`, toc.url);
  }

  return truncateFinalOutput([`手册: oracle ${oracleVer} / ${book}`, '', blocks.join('\n\n---\n\n')].join('\n'));
}

async function lookupPostgres(
  params: LookupParams,
  version: string,
  config: Config,
  callerSignal: AbortSignal | undefined,
  deps: FetcherDeps,
): Promise<string> {
  const major = normalizeMajorVersion(version);
  const searchUrl = `https://www.postgresql.org/search/?u=%2Fdocs%2F${encodeURIComponent(major)}%2F&q=${encodeURIComponent(params.query)}`;
  const searchPage = await fetchOfficialText(searchUrl, 'page', config, callerSignal, deps);
  const links = extractLinks(searchPage.body, searchPage.url, config.allowedDomains);
  const docLinks = links
    .filter((l) => l.url.includes(`/docs/${major}/`) && !l.url.includes('/search/'))
    .map((l) => ({
      link: l,
      score: scoreTextMatch(l.title, params.query) + Math.floor(scoreTextMatch(l.url, params.query) / 2),
    }))
    .sort((a, b) => b.score - a.score);

  if (docLinks.length === 0) {
    return formatFallback(params, `PostgreSQL ${major} 站内搜索未返回文档链接`, searchUrl);
  }

  const top = docLinks.slice(0, 2);
  const perDocBudget = top.length === 2 ? Math.floor(MAX_SECTION_CHARS / 2) : MAX_SECTION_CHARS;
  const blocks: string[] = [];

  for (const item of top) {
    try {
      const page = await fetchOfficialText(item.link.url, 'page', config, callerSignal, deps);
      const md = formatContentToMarkdown(page, 'postgres');
      const slice = sliceMarkdownByQuery(md, params.query, perDocBudget);
      blocks.push(
        [
          `### ${item.link.title}`,
          `来源: ${page.url}${page.fromCache ? ' (cache)' : ''}`,
          '',
          slice,
        ].join('\n'),
      );
    } catch (err) {
      if (isCallerAbortError(err, callerSignal)) throw err;
    }
  }

  if (blocks.length === 0) {
    return formatFallback(params, `PostgreSQL ${major} 候选页面抓取失败`, searchUrl);
  }

  return truncateFinalOutput([`文档: postgresql ${major}`, '', blocks.join('\n\n---\n\n')].join('\n'));
}

async function lookupMysql(
  params: LookupParams,
  version: string,
  config: Config,
  callerSignal: AbortSignal | undefined,
  deps: FetcherDeps,
): Promise<string> {
  const searchUrl = `https://dev.mysql.com/doc/search/?q=${encodeURIComponent(params.query)}&d=201`;
  const searchPage = await fetchOfficialText(searchUrl, 'page', config, callerSignal, deps);
  const links = extractLinks(searchPage.body, searchPage.url, config.allowedDomains);
  const verPrefix = `/doc/refman/${version}/en/`;

  const candidates = links
    .filter((l) => l.url.includes('/doc/refman/') && !l.url.includes('/doc/search/'))
    .map((l) => {
      let score = scoreTextMatch(l.title, params.query) + Math.floor(scoreTextMatch(l.url, params.query) / 2);
      if (l.url.includes(verPrefix)) score += 15;
      return { link: l, score };
    })
    .sort((a, b) => b.score - a.score);

  if (candidates.length === 0) {
    return formatFallback(params, `MySQL ${version} 站内搜索未返回手册链接`, searchUrl);
  }

  const top = candidates.slice(0, 2);
  const perDocBudget = top.length === 2 ? Math.floor(MAX_SECTION_CHARS / 2) : MAX_SECTION_CHARS;
  const blocks: string[] = [];

  for (const item of top) {
    try {
      const page = await fetchOfficialText(item.link.url, 'page', config, callerSignal, deps);
      const md = formatContentToMarkdown(page, 'mysql');
      const slice = sliceMarkdownByQuery(md, params.query, perDocBudget);
      blocks.push(
        [
          `### ${item.link.title}`,
          `来源: ${page.url}${page.fromCache ? ' (cache)' : ''}`,
          '',
          slice,
        ].join('\n'),
      );
    } catch (err) {
      if (isCallerAbortError(err, callerSignal)) throw err;
    }
  }

  if (blocks.length === 0) {
    return formatFallback(params, `MySQL ${version} 候选页面抓取失败`, searchUrl);
  }

  return truncateFinalOutput([`文档: mysql ${version}`, '', blocks.join('\n\n---\n\n')].join('\n'));
}

async function lookupMariaDb(
  params: LookupParams,
  version: string,
  config: Config,
  callerSignal: AbortSignal | undefined,
  deps: FetcherDeps,
): Promise<string> {
  const llmsUrl = 'https://mariadb.com/docs/server/llms.txt';
  const indexPage = await fetchOfficialText(llmsUrl, 'index', config, callerSignal, deps);
  const entries = parseMariaDbLlmsTxt(indexPage.body, config.allowedDomains);

  const scored = entries
    .map((entry) => ({
      entry,
      score:
        scoreTextMatch(entry.title, params.query) * 2 +
        scoreTextMatch(entry.description, params.query) +
        Math.floor(scoreTextMatch(entry.url, params.query) / 2),
    }))
    .filter((item) => item.score > 0)
    .sort((a, b) => b.score - a.score);

  if (scored.length === 0) {
    return formatFallback(params, `MariaDB llms.txt 索引中未命中 "${params.query}"`, llmsUrl);
  }

  const top = scored.slice(0, 2);
  const perDocBudget = top.length === 2 ? Math.floor(MAX_SECTION_CHARS / 2) : MAX_SECTION_CHARS;
  const blocks: string[] = [];

  for (const item of top) {
    try {
      const page = await fetchOfficialText(item.entry.url, 'page', config, callerSignal, deps);
      const md = formatContentToMarkdown(page, 'mariadb');
      const slice = sliceMarkdownByQuery(md, params.query, perDocBudget);
      blocks.push(
        [
          `### ${item.entry.title}`,
          `来源: ${page.url}${page.fromCache ? ' (cache)' : ''}`,
          '',
          slice,
        ].join('\n'),
      );
    } catch (err) {
      if (isCallerAbortError(err, callerSignal)) throw err;
    }
  }

  if (blocks.length === 0) {
    return formatFallback(params, `MariaDB 候选页面抓取失败`, llmsUrl);
  }

  return truncateFinalOutput([`文档: mariadb ${version}`, '', blocks.join('\n\n---\n\n')].join('\n'));
}

const EXBASE_QUERY_RE =
  /\bexbase\b|dts-nodemgr|dts-metanode|exbase_confdb|vastcortex|迁移作业|离线迁移|在线迁移|双向同步|反向迁移|数据源管理|智能改写|mapper扫描/i;

export function normalizeVastbaseVersion(version: string): string {
  const trimmed = version.trim();
  if (!trimmed) return 'V2.2.15';
  if (/^v\d/i.test(trimmed)) return `V${trimmed.slice(1)}`;
  if (/^\d/.test(trimmed)) return `V${trimmed}`;
  return trimmed;
}

export function resolveVastdataProduct(
  params: LookupParams,
  config: Config,
): { productCode: 'VastbaseG100' | 'exBase'; version: string } {
  const isExbase =
    params.book === 'exbase' ||
    (params.book !== 'vastbaseg100' &&
      ((params.version !== undefined && /^v?4\./i.test(params.version.trim())) ||
        EXBASE_QUERY_RE.test(params.query)));

  const productCode: 'VastbaseG100' | 'exBase' = isExbase ? 'exBase' : 'VastbaseG100';
  const defaultVer = isExbase ? config.defaultExbaseVersion : config.defaultVastbaseVersion;
  const version = normalizeVastbaseVersion(params.version?.trim() || defaultVer);
  return { productCode, version };
}

function stripInlineHtmlTags(input: string): string {
  return input
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&amp;/gi, '&')
    .trim();
}

interface VastdataSearchItem {
  uid?: string;
  productCode?: string;
  version?: string;
  docType?: string;
  langType?: string;
  currentPath?: string;
  description?: string;
  content?: string;
}

interface VastdataSearchResponse {
  code?: number;
  data?: {
    list?: VastdataSearchItem[];
  };
}

function parseVastdataDirectUrl(rawUrl: string):
  | {
      kind: 'page';
      lang: string;
      productCode: string;
      version: string;
      docType: string;
      uid: string;
      canonicalUrl: string;
      apiUrl: string;
    }
  | {
      kind: 'root';
      lang: string;
      productCode: string;
      version: string;
      docType: string;
      canonicalUrl: string;
    }
  | undefined {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return undefined;
  }
  if (parsed.hostname.toLowerCase() !== 'docs.vastdata.com.cn') return undefined;
  const parts = parsed.pathname.split('/').filter(Boolean);
  if (parts.length === 5 && /^[a-z]{2}_[A-Z]{2}$/.test(parts[0]!) && /^[a-f0-9-]{8,}$/i.test(parts[4]!)) {
    const [lang, productCode, version, docType, uid] = parts as [string, string, string, string, string];
    return {
      kind: 'page',
      lang,
      productCode,
      version,
      docType,
      uid,
      canonicalUrl: `https://docs.vastdata.com.cn/${lang}/${productCode}/${version}/${docType}/${uid}`,
      apiUrl: `https://docs.vastdata.com.cn/api-docCenter/homePage/getDocContent/${lang}/${productCode}/${version}/${docType}/${uid}`,
    };
  }
  if (parts.length === 4 && /^[a-z]{2}_[A-Z]{2}$/.test(parts[0]!)) {
    const [lang, productCode, version, docType] = parts as [string, string, string, string];
    return {
      kind: 'root',
      lang,
      productCode,
      version,
      docType,
      canonicalUrl: `https://docs.vastdata.com.cn/${lang}/${productCode}/${version}/${docType}`,
    };
  }
  return undefined;
}

async function lookupVastbase(
  params: LookupParams,
  config: Config,
  callerSignal: AbortSignal | undefined,
  deps: FetcherDeps,
  overrideProduct?: { productCode: string; version: string; lang?: string; docType?: string },
): Promise<string> {
  const resolved = overrideProduct ?? resolveVastdataProduct(params, config);
  const lang = overrideProduct?.lang ?? 'zh_CN';
  const defaultDocType = overrideProduct?.docType ?? '1';
  const productCode = resolved.productCode;
  const version = normalizeVastbaseVersion(resolved.version);

  const searchUrl =
    `https://docs.vastdata.com.cn/api-docCenter/search/searchPage` +
    `?keywords=${encodeURIComponent(params.query)}` +
    `&pageNum=1&pageSize=5` +
    `&langType=${encodeURIComponent(lang)}` +
    `&productCode=${encodeURIComponent(productCode)}` +
    `&version=${encodeURIComponent(version)}`;

  const searchRes = await fetchOfficialText(searchUrl, 'page', config, callerSignal, deps);
  let items: VastdataSearchItem[] = [];
  try {
    const json = JSON.parse(searchRes.body) as VastdataSearchResponse;
    items = Array.isArray(json.data?.list) ? json.data.list : [];
  } catch {
    return formatFallback(params, `Vastdata 官方搜索接口返回非 JSON 内容`, searchUrl);
  }

  if (items.length === 0) {
    return formatFallback(
      params,
      `${productCode} ${version} 官方文档搜索未命中 "${params.query}"`,
      `https://docs.vastdata.com.cn/${lang}/${productCode}/${version}/${defaultDocType}`,
    );
  }

  const top = items.slice(0, 2);
  const perDocBudget = top.length === 2 ? Math.floor(MAX_SECTION_CHARS / 2) : MAX_SECTION_CHARS;
  const blocks: string[] = [];

  for (const item of top) {
    const itemLang = item.langType || lang;
    const itemProd = item.productCode || productCode;
    const itemVer = item.version || version;
    const itemDocType = item.docType || defaultDocType;
    const itemUid = item.uid || '';
    const title = stripInlineHtmlTags(item.currentPath || item.description || itemUid || productCode);
    const canonicalUrl = itemUid
      ? `https://docs.vastdata.com.cn/${itemLang}/${itemProd}/${itemVer}/${itemDocType}/${itemUid}`
      : `https://docs.vastdata.com.cn/${itemLang}/${itemProd}/${itemVer}/${itemDocType}`;

    if (itemUid) {
      const apiUrl =
        `https://docs.vastdata.com.cn/api-docCenter/homePage/getDocContent/` +
        `${encodeURIComponent(itemLang)}/${encodeURIComponent(itemProd)}/` +
        `${encodeURIComponent(itemVer)}/${encodeURIComponent(itemDocType)}/${encodeURIComponent(itemUid)}`;
      try {
        const page = await fetchOfficialText(apiUrl, 'page', config, callerSignal, deps);
        const md = renderVastdataDocJson(page.body);
        if (md) {
          const slice = sliceMarkdownByQuery(md, params.query, perDocBudget);
          blocks.push(
            [
              `### ${title}`,
              `来源: ${canonicalUrl}${page.fromCache ? ' (cache)' : ''}`,
              '',
              slice,
            ].join('\n'),
          );
          continue;
        }
      } catch (err) {
        if (isCallerAbortError(err, callerSignal)) throw err;
      }
    }

    // Fallback to search snippet if getDocContent failed or returned empty
    const snippet = cleanWhitespace(stripInlineHtmlTags(item.content || item.description || ''));
    if (snippet) {
      blocks.push(
        [
          `### ${title}`,
          `来源: ${canonicalUrl} (snippet)`,
          '',
          sliceMarkdownByQuery(snippet, params.query, perDocBudget),
        ].join('\n'),
      );
    }
  }

  if (blocks.length === 0) {
    return formatFallback(
      params,
      `${productCode} ${version} 候选页面正文提取失败`,
      `https://docs.vastdata.com.cn/${lang}/${productCode}/${version}/${defaultDocType}`,
    );
  }

  return truncateFinalOutput([`文档: ${productCode} ${version}`, '', blocks.join('\n\n---\n\n')].join('\n'));
}

export async function lookupOfficialDocs(
  params: LookupParams,
  config: Config,
  callerSignal?: AbortSignal,
  deps: FetcherDeps = {},
): Promise<string> {
  const defaultVersions: Record<DbEngine, string> = {
    oracle: config.defaultOracleVersion,
    mysql: config.defaultMysqlVersion,
    mariadb: config.defaultMariadbVersion,
    postgres: config.defaultPostgresVersion,
    vastbase:
      params.book === 'exbase' ? config.defaultExbaseVersion : config.defaultVastbaseVersion,
  };
  const version = (params.version?.trim() || defaultVersions[params.engine]).trim();
  const normalizedParams: LookupParams = { ...params, version };

  try {
    if (normalizedParams.directUrl) {
      const validated = validateOfficialUrl(normalizedParams.directUrl, config.allowedDomains);
      const vastdataDirect = parseVastdataDirectUrl(validated.href);
      if (vastdataDirect) {
        if (vastdataDirect.kind === 'root') {
          return await lookupVastbase(normalizedParams, config, callerSignal, deps, {
            productCode: vastdataDirect.productCode,
            version: vastdataDirect.version,
            lang: vastdataDirect.lang,
            docType: vastdataDirect.docType,
          });
        }
        const page = await fetchOfficialText(vastdataDirect.apiUrl, 'page', config, callerSignal, deps);
        const md = renderVastdataDocJson(page.body);
        if (!md) {
          return formatFallback(
            normalizedParams,
            'Vastdata 官方页面正文解析为空',
            vastdataDirect.canonicalUrl,
          );
        }
        const body = sliceMarkdownByQuery(md, normalizedParams.query);
        return truncateFinalOutput(
          [
            `来源: ${vastdataDirect.canonicalUrl}${page.fromCache ? ' (cache)' : ''}`,
            `引擎: vastbase (${vastdataDirect.productCode} ${vastdataDirect.version})`,
            '',
            body,
          ].join('\n'),
        );
      }

      const page = await fetchOfficialText(validated.href, 'page', config, callerSignal, deps);
      const md = formatContentToMarkdown(page, normalizedParams.engine);
      const errorInfo =
        normalizedParams.engine === 'oracle' ? parseOracleErrorCode(normalizedParams.query) : undefined;
      const body = errorInfo
        ? extractOracleErrorSection(md, errorInfo.code) ?? sliceMarkdownByQuery(md, normalizedParams.query)
        : sliceMarkdownByQuery(md, normalizedParams.query);
      return truncateFinalOutput(
        [
          `来源: ${page.url}${page.fromCache ? ' (cache)' : ''}`,
          `引擎: ${normalizedParams.engine} ${version}`,
          '',
          body,
        ].join('\n'),
      );
    }

    switch (normalizedParams.engine) {
      case 'oracle':
        return await lookupOracle(normalizedParams, version, config, callerSignal, deps);
      case 'postgres':
        return await lookupPostgres(normalizedParams, version, config, callerSignal, deps);
      case 'mysql':
        return await lookupMysql(normalizedParams, version, config, callerSignal, deps);
      case 'mariadb':
        return await lookupMariaDb(normalizedParams, version, config, callerSignal, deps);
      case 'vastbase':
        return await lookupVastbase(params, config, callerSignal, deps);
    }
  } catch (err) {
    if (isCallerAbortError(err, callerSignal)) {
      throw err;
    }
    const reason = err instanceof Error ? err.message : String(err);
    return formatFallback(normalizedParams, reason, normalizedParams.directUrl);
  }
}
