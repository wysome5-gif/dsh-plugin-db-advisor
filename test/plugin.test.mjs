import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

import {
  apply,
  name as pluginName,
  inject as pluginInject,
  resolveConfig,
  lookupOfficialDocs,
  presentLookupCall,
  presentLookupResult,
} from '../lib/index.js';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import zlib from 'node:zlib';
import {
  decodeHtmlEntities,
  extractHtmlLinks,
  renderHtmlToMarkdown,
  renderVastdataDocJson,
} from '../lib/html.js';
import {
  MAX_OUTPUT_CHARS,
  MAX_RESPONSE_BYTES,
  validateOfficialUrl,
  isPrivateOrReservedIp,
  selectConnectAddresses,
  extractOracleErrorSection,
  parseMariaDbLlmsTxt,
  sliceMarkdownByQuery,
  normalizeVastbaseVersion,
  resolveVastdataProduct,
} from '../lib/fetcher.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

const EXPECTED_SKILLS = [
  'oracle-official-lookup',
  'oracle-index-maintenance',
  'oracle-diag-file-cleanup',
  'oracle-rac-cluster-triage',
  'oracle-rac-gc-asm-triage',
  'mysql-stuck-statement-triage',
  'mysql-admin-password-recovery',
  'postgres-lock-and-stuck-triage',
  'postgres-vacuum-bloat-wraparound',
  'postgres-wal-disk-cleanup',
  'postgres-admin-auth-recovery',
  'vastbase-exbase-triage',
];

const DEGRADATION_CLAUSE =
  '若 `db_official_doc_lookup` 返回超时、404 或未命中目标段落，须在回复开头如实注明「未能实时拉取官方文档原文，以下基于对应版本通行规范给出，执行前请本地复核」，严禁伪造官方链接或原文措辞。';

function makeTempConfig(cacheDir, overrides = {}) {
  return resolveConfig({
    cacheDir,
    timeoutMs: 3000,
    ...overrides,
  });
}

function publicDns() {
  return async () => [{ address: '203.0.113.10', family: 4 }];
}

function htmlResponse(body, url, status = 200, extraHeaders = {}) {
  return new Response(body, {
    status,
    headers: {
      'content-type': 'text/html; charset=utf-8',
      ...extraHeaders,
    },
  });
}

test('resolveConfig provides defaults and validates invalid fields', () => {
  const cfg = resolveConfig();
  assert.equal(cfg.defaultOracleVersion, '19');
  assert.equal(cfg.defaultMysqlVersion, '8.0');
  assert.equal(cfg.defaultMariadbVersion, '11.4');
  assert.equal(cfg.defaultPostgresVersion, '16');
  assert.equal(cfg.defaultVastbaseVersion, 'V2.2.15');
  assert.equal(cfg.defaultExbaseVersion, 'V4.12');
  assert.equal(cfg.timeoutMs, 12000);
  assert.equal(cfg.indexTtlHours, 168);
  assert.equal(cfg.pageTtlHours, 48);
  assert.equal(cfg.ipFamily, 'ipv4');
  assert.equal(resolveConfig({ ipFamily: 'auto' }).ipFamily, 'auto');
  assert.equal(resolveConfig({ ipFamily: 'ipv4' }).ipFamily, 'ipv4');
  assert.equal(resolveConfig({ ipFamily: 'ipv6' }).ipFamily, 'ipv6');
  assert.throws(() => resolveConfig({ ipFamily: 'dual' }));
  assert.deepEqual(cfg.allowedDomains, [
    'docs.oracle.com',
    'dev.mysql.com',
    'mariadb.com',
    'www.postgresql.org',
    'docs.vastdata.com.cn',
  ]);

  assert.throws(() => resolveConfig({ timeoutMs: 0 }));
  assert.throws(() => resolveConfig({ indexTtlHours: -1 }));
  assert.throws(() => resolveConfig({ allowedDomains: [] }));
  assert.throws(() => resolveConfig({ allowedDomains: ['*.oracle.com'] }));
  assert.throws(() => resolveConfig({ allowedDomains: ['https://docs.oracle.com'] }));
});

test('SSRF and whitelist URL validation blocks unsafe targets', () => {
  const domains = resolveConfig().allowedDomains;

  // Allowed official URLs
  assert.equal(
    validateOfficialUrl('https://docs.oracle.com/en/database/oracle/oracle-database/19/errmg/toc.htm', domains).hostname,
    'docs.oracle.com',
  );
  assert.equal(
    validateOfficialUrl('https://www.postgresql.org/docs/16/explicit-locking.html', domains).hostname,
    'www.postgresql.org',
  );

  // Blocked schemes, credentials, domains, IP literals, localhost
  assert.throws(() => validateOfficialUrl('http://docs.oracle.com/foo', domains));
  assert.throws(() => validateOfficialUrl('file:///etc/passwd', domains));
  assert.throws(() => validateOfficialUrl('https://user:pass@docs.oracle.com/foo', domains));
  assert.throws(() => validateOfficialUrl('https://evil.example.com/doc', domains));
  assert.throws(() => validateOfficialUrl('https://localhost/doc', domains));
  assert.throws(() => validateOfficialUrl('https://127.0.0.1/doc', domains));
  assert.throws(() => validateOfficialUrl('https://[::1]/doc', domains));
  assert.throws(() => validateOfficialUrl('https://internal.local/doc', domains));

  // IP range checks
  for (const blocked of [
    '127.0.0.1',
    '10.0.0.5',
    '172.16.0.1',
    '172.31.255.254',
    '192.168.1.1',
    '169.254.169.254',
    '0.0.0.0',
    '100.64.0.1',
    '224.0.0.1',
    '::1',
    '::',
    'fc00::1',
    'fd12:3456::1',
    'fe80::1',
    'ff02::1',
    '::ffff:127.0.0.1',
    '::ffff:10.0.0.1',
  ]) {
    assert.equal(isPrivateOrReservedIp(blocked), true, `Expected ${blocked} to be blocked`);
  }
  for (const allowed of ['93.184.216.34', '203.0.113.10', '2606:2800:220:1:248:1893:25c8:1946']) {
    assert.equal(isPrivateOrReservedIp(allowed), false, `Expected ${allowed} to be allowed`);
  }
});

test('fetcher blocks redirects to non-whitelisted hosts and oversized bodies', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'db-advisor-ssrf-'));
  try {
    const config = makeTempConfig(tmpDir);

    const redirectOut = await lookupOfficialDocs(
      {
        engine: 'postgres',
        query: 'locking',
        directUrl: 'https://www.postgresql.org/docs/16/redirect-test.html',
      },
      config,
      undefined,
      {
        dnsLookup: publicDns(),
        fetchImpl: async () =>
          new Response('', {
            status: 302,
            headers: { location: 'https://evil.example.com/steal' },
          }),
      },
    );
    assert.match(redirectOut, /未能实时获取/);
    assert.match(redirectOut, /Blocked non-whitelisted domain/);

    const privateDnsOut = await lookupOfficialDocs(
      {
        engine: 'postgres',
        query: 'locking',
        directUrl: 'https://www.postgresql.org/docs/16/private-ip.html',
      },
      config,
      undefined,
      {
        dnsLookup: async () => [{ address: '127.0.0.1', family: 4 }],
        fetchImpl: async () => {
          throw new Error('Should not have called fetch');
        },
      },
    );
    assert.match(privateDnsOut, /Blocked SSRF target IP/);

    const bigOut = await lookupOfficialDocs(
      {
        engine: 'postgres',
        query: 'locking',
        directUrl: 'https://www.postgresql.org/docs/16/huge.html',
      },
      config,
      undefined,
      {
        dnsLookup: publicDns(),
        fetchImpl: async () =>
          new Response('x'.repeat(MAX_RESPONSE_BYTES + 1024), {
            status: 200,
            headers: { 'content-type': 'text/plain' },
          }),
      },
    );
    assert.match(bigOut, /exceeds maximum allowed size/i);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('two-level disk cache honors index and page TTLs', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'db-advisor-cache-'));
  try {
    let nowMs = 1_700_000_000_000;
    let calls = 0;
    const config = makeTempConfig(tmpDir, { indexTtlHours: 168, pageTtlHours: 48 });

    const deps = {
      now: () => nowMs,
      dnsLookup: publicDns(),
      fetchImpl: async (url) => {
        calls += 1;
        if (url.endsWith('llms.txt')) {
          return new Response(
            '- [Metadata Locks](https://mariadb.com/docs/server/reference/locks.md): MDL troubleshooting guide\n',
            { status: 200, headers: { 'content-type': 'text/plain' } },
          );
        }
        return new Response('# Metadata Locks\nUse information_schema.metadata_lock_info.', {
          status: 200,
          headers: { 'content-type': 'text/markdown' },
        });
      },
    };

    const first = await lookupOfficialDocs({ engine: 'mariadb', query: 'metadata locks' }, config, undefined, deps);
    assert.equal(calls, 2);
    assert.match(first, /metadata_lock_info/);

    // Verify both cache tiers were created on disk
    const indexFiles = await fs.readdir(path.join(tmpDir, 'index'));
    const pageFiles = await fs.readdir(path.join(tmpDir, 'page'));
    assert.equal(indexFiles.length, 1);
    assert.equal(pageFiles.length, 1);

    // Within both TTLs -> 0 new fetches
    const second = await lookupOfficialDocs({ engine: 'mariadb', query: 'metadata locks' }, config, undefined, deps);
    assert.equal(calls, 2);
    assert.match(second, /\(cache\)/);

    // Advance 49h: page expired, index still fresh -> 1 fetch
    nowMs += 49 * 3_600_000;
    await lookupOfficialDocs({ engine: 'mariadb', query: 'metadata locks' }, config, undefined, deps);
    assert.equal(calls, 3);

    // Advance past 168h index TTL -> 2 fetches
    nowMs += 130 * 3_600_000;
    await lookupOfficialDocs({ engine: 'mariadb', query: 'metadata locks' }, config, undefined, deps);
    assert.equal(calls, 5);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('Oracle errmg range lookup slices exact Cause and Action', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'db-advisor-oracle-'));
  try {
    const tocHtml = `
      <html><body>
        <a href="ORA-08000.html">ORA-08000 to ORA-08999</a>
        <a href="ORA-01000.html">ORA-01000 to ORA-01999</a>
      </body></html>
    `;
    const rangeHtml = `
      <html><body><article>
        <h2>ORA-08103: object no longer exists</h2>
        <p><strong>Cause:</strong> The object has been deleted by another user.</p>
        <p><strong>Action:</strong> Remove references to the object.</p>
        <h2>ORA-08104: this index object is being online built or rebuilt</h2>
        <p><strong>Cause:</strong> The index is being created or rebuilt or waited for recovering from the online (re)build.</p>
        <p><strong>Action:</strong> Wait or clean with DBMS_REPAIR.ONLINE_INDEX_CLEAN.</p>
        <h2>ORA-08105: Oracle event to turn off SMON cleanup</h2>
        <p><strong>Cause:</strong> Internal event.</p>
      </article></body></html>
    `;
    const sliced = extractOracleErrorSection(rangeHtml, 'ORA-08104');
    assert.ok(sliced);
    assert.match(sliced, /ORA-08104/);
    assert.match(sliced, /DBMS_REPAIR\.ONLINE_INDEX_CLEAN/);
    assert.doesNotMatch(sliced, /ORA-08105/);

    const config = makeTempConfig(tmpDir);
    const out = await lookupOfficialDocs(
      { engine: 'oracle', query: 'ORA-08104', book: 'errmg', version: '19c' },
      config,
      undefined,
      {
        dnsLookup: publicDns(),
        fetchImpl: async (url) => {
          if (url.endsWith('/toc.htm')) return htmlResponse(tocHtml, url);
          if (url.endsWith('/ORA-08000.html')) return htmlResponse(rangeHtml, url);
          return new Response('Not found', { status: 404 });
        },
      },
    );
    assert.match(out, /命中错误码: ORA-08104/);
    assert.match(out, /DBMS_REPAIR\.ONLINE_INDEX_CLEAN/);
    assert.match(out, /https:\/\/docs\.oracle\.com\/en\/database\/oracle\/oracle-database\/19\/errmg\/ORA-08000\.html/);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('Oracle sqlrf TOC scoring, Postgres #docContent, MySQL refman preference, MariaDB llms.txt', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'db-advisor-engines-'));
  try {
    const config = makeTempConfig(tmpDir);
    const deps = {
      dnsLookup: publicDns(),
      fetchImpl: async (url) => {
        if (url.includes('/sqlrf/toc.htm')) {
          return htmlResponse(
            '<a href="ALTER-INDEX.html">ALTER INDEX REBUILD ONLINE</a><a href="SELECT.html">SELECT Statement</a>',
            url,
          );
        }
        if (url.endsWith('/ALTER-INDEX.html')) {
          return htmlResponse(
            '<article><h1>ALTER INDEX</h1><p>Use REBUILD ONLINE PARALLEL carefully and reset with NOPARALLEL.</p></article>',
            url,
          );
        }
        if (url.startsWith('https://www.postgresql.org/search/')) {
          return htmlResponse(
            '<div class="search-results"><a href="/docs/16/explicit-locking.html">Explicit Locking</a><a href="/docs/15/old.html">Old</a></div>',
            url,
          );
        }
        if (url === 'https://www.postgresql.org/docs/16/explicit-locking.html') {
          return htmlResponse(
            '<div id="docVersions">Old Versions</div><aside>Side</aside><div id="docContent"><h1>Explicit Locking</h1><p>AccessExclusiveLock conflicts with locks of all modes.</p></div>',
            url,
          );
        }
        if (url.startsWith('https://dev.mysql.com/doc/search/')) {
          return htmlResponse(
            '<a href="/doc/refman/5.7/en/metadata-locking.html">Metadata Locking 5.7</a><a href="/doc/refman/8.0/en/metadata-locking.html">Metadata Locking 8.0</a>',
            url,
          );
        }
        if (url === 'https://dev.mysql.com/doc/refman/8.0/en/metadata-locking.html') {
          return htmlResponse(
            '<main><div class="section"><h1>Metadata Locking</h1><p>MySQL 8.0 uses performance_schema.metadata_locks.</p></div></main>',
            url,
          );
        }
        return new Response('not found', { status: 404 });
      },
    };

    const oracleOut = await lookupOfficialDocs(
      { engine: 'oracle', query: 'ALTER INDEX REBUILD ONLINE', book: 'sqlrf' },
      config,
      undefined,
      deps,
    );
    assert.match(oracleOut, /NOPARALLEL/);

    const pgOut = await lookupOfficialDocs(
      { engine: 'postgres', query: 'AccessExclusiveLock', version: '16.4' },
      config,
      undefined,
      deps,
    );
    assert.match(pgOut, /conflicts with locks of all modes/);
    assert.doesNotMatch(pgOut, /Old Versions/);

    const mysqlOut = await lookupOfficialDocs(
      { engine: 'mysql', query: 'metadata locking', version: '8.0' },
      config,
      undefined,
      deps,
    );
    assert.match(mysqlOut, /\/doc\/refman\/8\.0\/en\/metadata-locking\.html/);
    assert.match(mysqlOut, /performance_schema\.metadata_locks/);

    const entries = parseMariaDbLlmsTxt(
      '- [Ok](https://mariadb.com/docs/server/ok.md): valid\n- [Bad](https://evil.example/bad.md): drop\n',
      config.allowedDomains,
    );
    assert.equal(entries.length, 1);
    assert.equal(entries[0].title, 'Ok');

    // Long markdown slicing stays bounded
    const longMd = '# Intro\n' + 'filler '.repeat(1200) + '\n# Target\nAccessExclusiveLock detail here.';
    const sliced = sliceMarkdownByQuery(longMd, 'AccessExclusiveLock', 600);
    assert.ok(sliced.length <= 650);
    assert.match(sliced, /AccessExclusiveLock detail here/);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('selectConnectAddresses enforces IPv4-first ordering and family filters', () => {
  const mixed = [
    { address: '2606:2800:220:1:248:1893:25c8:1946', family: 6 },
    { address: '2606:2800:220:1:248:1893:25c8:1947', family: 6 },
    { address: '203.0.113.10', family: 4 },
    { address: '203.0.113.11', family: 4 },
    { address: '203.0.113.12', family: 4 },
  ];

  // auto puts up to 2 IPv4 first, then 1 IPv6 fallback (capped at 3)
  assert.deepEqual(selectConnectAddresses(mixed, 'auto'), [
    { address: '203.0.113.10', family: 4 },
    { address: '203.0.113.11', family: 4 },
    { address: '2606:2800:220:1:248:1893:25c8:1946', family: 6 },
  ]);

  // auto with only IPv6 still returns up to 3 IPv6 records
  const v6Only = mixed.filter((a) => a.family === 6);
  assert.deepEqual(selectConnectAddresses(v6Only, 'auto'), v6Only);

  // ipv4 filters out IPv6 and throws when none exist
  assert.deepEqual(selectConnectAddresses(mixed, 'ipv4'), [
    { address: '203.0.113.10', family: 4 },
    { address: '203.0.113.11', family: 4 },
    { address: '203.0.113.12', family: 4 },
  ]);
  assert.throws(() => selectConnectAddresses(v6Only, 'ipv4'), /No IPv4/);

  // ipv6 filters out IPv4 and throws when none exist
  const v4Only = mixed.filter((a) => a.family === 4);
  assert.deepEqual(selectConnectAddresses(mixed, 'ipv6'), v6Only);
  assert.throws(() => selectConnectAddresses(v4Only, 'ipv6'), /No IPv6/);
});

test('native node:https transport pins validated IPs, disables autoSelectFamily, decompresses gzip/br, follows redirects, and retries ENETUNREACH', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'db-advisor-https-'));
  try {
    const config = makeTempConfig(tmpDir, { ipFamily: 'auto' });
    const observedCalls = [];

    function makeMockRequest(handler) {
      return (options, callback) => {
        const req = new EventEmitter();
        req.destroyed = false;
        req.destroy = () => {
          req.destroyed = true;
          return req;
        };
        req.end = () => {
          queueMicrotask(() => {
            const lookupAll = [];
            const lookupSingle = [];
            options.lookup(options.hostname, { all: true }, (err, list) => {
              lookupAll.push({ err, list });
            });
            options.lookup(options.hostname, (err, addr, family) => {
              lookupSingle.push({ err, addr, family });
            });
            observedCalls.push({ options, lookupAll, lookupSingle });
            handler(options, req, callback, lookupSingle[0]);
          });
        };
        return req;
      };
    }

    function sendMockResponse(callback, statusCode, headers, payload) {
      const res = new PassThrough();
      res.statusCode = statusCode;
      res.statusMessage = statusCode === 200 ? 'OK' : statusCode === 302 ? 'Found' : 'Err';
      res.headers = headers;
      callback(res);
      if (payload !== undefined && payload.length > 0) {
        res.end(payload);
      } else {
        res.end();
      }
    }

    // 1. First IPv4 fails with ENETUNREACH -> retries second IPv4, follows 302 redirect, decompresses gzip
    const gzipPayload = zlib.gzipSync(
      Buffer.from('<html><body><article><h1>Oracle 19c</h1><p>ORA-08104 gzip body.</p></article></body></html>'),
    );
    let attempt = 0;
    const out = await lookupOfficialDocs(
      {
        engine: 'oracle',
        query: 'ORA-08104',
        directUrl: 'https://docs.oracle.com/en/database/oracle/oracle-database/19/errmg/start.html',
      },
      config,
      undefined,
      {
        dnsLookup: async () => [
          { address: '2606:2800:220:1:248:1893:25c8:1946', family: 6 },
          { address: '203.0.113.10', family: 4 },
          { address: '203.0.113.11', family: 4 },
        ],
        httpsRequestImpl: makeMockRequest((options, req, callback, picked) => {
          attempt += 1;
          assert.equal(options.autoSelectFamily, false);
          assert.equal(options.agent, false);
          assert.equal(options.servername, 'docs.oracle.com');
          if (attempt === 1) {
            assert.equal(picked.addr, '203.0.113.10');
            assert.equal(picked.family, 4);
            const err = Object.assign(new Error('connect ENETUNREACH'), { code: 'ENETUNREACH' });
            req.emit('error', err);
            return;
          }
          if (attempt === 2) {
            assert.equal(picked.addr, '203.0.113.11');
            sendMockResponse(callback, 302, {
              location: 'https://docs.oracle.com/en/database/oracle/oracle-database/19/errmg/final.html',
            });
            return;
          }
          assert.equal(options.path, '/en/database/oracle/oracle-database/19/errmg/final.html');
          sendMockResponse(
            callback,
            200,
            { 'content-type': 'text/html; charset=utf-8', 'content-encoding': 'gzip' },
            gzipPayload,
          );
        }),
      },
    );
    assert.equal(attempt, 3);
    assert.match(out, /ORA-08104 gzip body/);
    assert.deepEqual(observedCalls[0].lookupAll[0].list, [
      { address: '203.0.113.10', family: 4 },
    ]);

    // 2. Brotli decompression
    const brPayload = zlib.brotliCompressSync(
      Buffer.from('<html><body><div id="docContent"><h1>PG 16</h1><p>brotli doc ok.</p></div></body></html>'),
    );
    const brOut = await lookupOfficialDocs(
      {
        engine: 'postgres',
        query: 'brotli',
        directUrl: 'https://www.postgresql.org/docs/16/br-test.html',
      },
      config,
      undefined,
      {
        dnsLookup: publicDns(),
        httpsRequestImpl: makeMockRequest((_options, _req, callback) => {
          sendMockResponse(
            callback,
            200,
            { 'content-type': 'text/html', 'content-encoding': 'br' },
            brPayload,
          );
        }),
      },
    );
    assert.match(brOut, /brotli doc ok/);

    // 3. Decompression bomb / oversized decoded payload blocked
    const bombGzip = zlib.gzipSync(Buffer.alloc(MAX_RESPONSE_BYTES + 2048, 0x61));
    assert.ok(bombGzip.byteLength < MAX_RESPONSE_BYTES);
    const bombOut = await lookupOfficialDocs(
      {
        engine: 'postgres',
        query: 'bomb',
        directUrl: 'https://www.postgresql.org/docs/16/bomb.html',
      },
      config,
      undefined,
      {
        dnsLookup: publicDns(),
        httpsRequestImpl: makeMockRequest((_options, _req, callback) => {
          sendMockResponse(
            callback,
            200,
            { 'content-type': 'text/plain', 'content-encoding': 'gzip' },
            bombGzip,
          );
        }),
      },
    );
    assert.match(bombOut, /exceeds maximum allowed size/i);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('zero-dependency html parser converts headings, code blocks, tables, lists, entities, links, and strips noise', () => {
  assert.equal(decodeHtmlEntities('A &amp; B &lt; C &#65; &#x42; &mdash; ok'), 'A & B < C A B — ok');

  const sample = `
    <!DOCTYPE html>
    <html>
      <head>
        <style>.hidden { display: none; }</style>
        <script>if (a < b && c > d) { console.log("ignore"); }</script>
      </head>
      <body>
        <nav><a href="/nav">Nav Link</a></nav>
        <div id="docVersions">Version 15 | 16</div>
        <div id="docContent">
          <h1>Explicit Locking &amp; <code>pg_wal</code></h1>
          <div class="sidebar">Drop sidebar</div>
          <p style="display:none">Hidden text</p>
          <p>Use <strong>DBMS_REPAIR.ONLINE_INDEX_CLEAN</strong> with <em>care</em>.</p>
          <pre><code class="language-sql">SELECT * FROM pg_stat_activity WHERE state &lt;&gt; 'idle';</code></pre>
          <ul>
            <li>First item
              <ul><li>Nested item</li></ul>
            </li>
            <li>Second item</li>
          </ul>
          <table>
            <thead><tr><th>Mode</th><th>Conflict</th></tr></thead>
            <tbody><tr><td>AccessExclusiveLock</td><td>All | modes</td></tr></tbody>
          </table>
          <p>Unbalanced <b>bold text</p>
          <a href="/docs/16/sql-reindex.html">REINDEX Doc</a>
        </div>
        <footer>Footer noise</footer>
      </body>
    </html>
  `;

  const md = renderHtmlToMarkdown(sample, 'postgres');
  assert.match(md, /^# Explicit Locking & `pg_wal`/m);
  assert.match(md, /\*\*DBMS_REPAIR\.ONLINE_INDEX_CLEAN\*\*/);
  assert.match(md, /```sql\nSELECT \* FROM pg_stat_activity WHERE state <> 'idle';\n```/);
  assert.match(md, /- First item/);
  assert.match(md, / {2}- Nested item/);
  assert.match(md, /\| Mode \| Conflict \|/);
  assert.match(md, /\| AccessExclusiveLock \| All \\\| modes \|/);
  assert.match(md, /\[REINDEX Doc\]\(\/docs\/16\/sql-reindex\.html\)/);
  assert.doesNotMatch(md, /Drop sidebar|Version 15|Hidden text|Footer noise|console\.log|Nav Link/);

  const links = extractHtmlLinks(sample);
  assert.deepEqual(links, [
    { href: '/nav', title: 'Nav Link' },
    { href: '/docs/16/sql-reindex.html', title: 'REINDEX Doc' },
  ]);
});

test('Vastbase G100 and exBase lookup, ProseMirror JSON renderer, directUrl rewrite, and CJK slicing', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'db-advisor-vastbase-'));
  try {
    const config = makeTempConfig(tmpDir);
    assert.equal(normalizeVastbaseVersion('2.2.15'), 'V2.2.15');
    assert.equal(normalizeVastbaseVersion('v4.12'), 'V4.12');
    assert.deepEqual(resolveVastdataProduct({ engine: 'vastbase', query: 'vb_ctl' }, config), {
      productCode: 'VastbaseG100',
      version: 'V2.2.15',
    });
    assert.deepEqual(
      resolveVastdataProduct({ engine: 'vastbase', query: 'SSL认证', book: 'exbase' }, config),
      { productCode: 'exBase', version: 'V4.12' },
    );
    assert.deepEqual(
      resolveVastdataProduct({ engine: 'vastbase', query: 'dts-nodemgr 启动失败' }, config),
      { productCode: 'exBase', version: 'V4.12' },
    );

    const sampleDocJson = JSON.stringify({
      code: 200,
      data: {
        title: '启停数据库',
        content: {
          type: 'doc',
          content: [
            {
              type: 'paragraph',
              content: [
                { type: 'text', text: '使用 ', marks: [] },
                { type: 'text', text: 'vb_ctl', marks: [{ type: 'bold' }] },
                { type: 'text', text: ' 控制 ', marks: [] },
                { type: 'text', text: 'exbase_confdb', marks: [{ type: 'code' }] },
              ],
            },
            {
              type: 'codeBlock',
              attrs: { language: 'bash' },
              content: [{ type: 'text', text: 'vb_ctl status -D $PGDATA' }],
            },
            {
              type: 'bulletList',
              content: [
                {
                  type: 'listItem',
                  content: [
                    { type: 'paragraph', content: [{ type: 'text', text: '主节点' }] },
                    {
                      type: 'bulletList',
                      content: [
                        {
                          type: 'listItem',
                          content: [{ type: 'paragraph', content: [{ type: 'text', text: '备节点' }] }],
                        },
                      ],
                    },
                  ],
                },
              ],
            },
            {
              type: 'table',
              content: [
                {
                  type: 'tableRow',
                  content: [
                    { type: 'tableHeader', content: [{ type: 'paragraph', content: [{ type: 'text', text: '参数' }] }] },
                    { type: 'tableHeader', content: [{ type: 'paragraph', content: [{ type: 'text', text: '说明' }] }] },
                  ],
                },
                {
                  type: 'tableRow',
                  content: [
                    { type: 'tableCell', content: [{ type: 'paragraph', content: [{ type: 'text', text: '-m fast' }] }] },
                    { type: 'tableCell', content: [{ type: 'paragraph', content: [{ type: 'text', text: '快速停止' }] }] },
                  ],
                },
              ],
            },
            {
              type: 'paragraph',
              content: [
                {
                  type: 'linkcard',
                  attrs: { title: '高可用服务', href: '/zh_CN/VastbaseG100/V2.2.15/1/869ecd9545dc4d62b6246104a062dab4' },
                },
              ],
            },
          ],
        },
      },
    });

    const rendered = renderVastdataDocJson(sampleDocJson);
    assert.match(rendered, /^# 启停数据库/m);
    assert.match(rendered, /\*\*vb_ctl\*\*/);
    assert.match(rendered, /`exbase_confdb`/);
    assert.match(rendered, /```bash\nvb_ctl status -D \$PGDATA\n```/);
    assert.match(rendered, /- 主节点\n {2}- 备节点/);
    assert.match(rendered, /\| 参数 \| 说明 \|/);
    assert.match(rendered, /\| -m fast \| 快速停止 \|/);
    assert.match(
      rendered,
      /\[高可用服务\]\(https:\/\/docs\.vastdata\.com\.cn\/zh_CN\/VastbaseG100\/V2\.2\.15\/1\/869ecd9545dc4d62b6246104a062dab4\)/,
    );

    const deps = {
      dnsLookup: publicDns(),
      fetchImpl: async (url) => {
        if (url.includes('/search/searchPage') && url.includes('productCode=VastbaseG100')) {
          return new Response(
            JSON.stringify({
              code: 200,
              data: {
                list: [
                  {
                    uid: 'e1b847876be44a0e91b845127399c43d',
                    productCode: 'VastbaseG100',
                    version: 'V2.2.15',
                    docType: '1',
                    langType: 'zh_CN',
                    currentPath: '快速入门 > 启停数据库',
                    description: '<font color="#FF8B1E">vb_ctl</font>',
                    content: 'vb_ctl start / stop / status',
                  },
                ],
              },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        if (url.includes('/getDocContent/zh_CN/VastbaseG100/V2.2.15/1/e1b847876be44a0e91b845127399c43d')) {
          return new Response(sampleDocJson, {
            status: 200,
            headers: { 'content-type': 'application/json' },
          });
        }
        if (url.includes('/getDocContent/zh_CN/VastbaseG100/V2.2.15/1/5e69c6c52baf495fa711a525d1336bd6')) {
          return new Response(
            JSON.stringify({
              code: 200,
              data: {
                title: '关于Vastbase G100',
                content: {
                  type: 'doc',
                  content: [
                    { type: 'paragraph', content: [{ type: 'text', text: 'Vastbase G100 基于 openGauss 内核。' }] },
                  ],
                },
              },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        if (url.includes('/search/searchPage') && url.includes('productCode=exBase')) {
          return new Response(
            JSON.stringify({
              code: 200,
              data: {
                list: [
                  {
                    uid: 'd65a1a6e9b9b44b7b5426685546cb6e4',
                    productCode: 'exBase',
                    version: 'V4.12',
                    docType: '1',
                    langType: 'zh_CN',
                    currentPath: '常见问题 > 添加数据源提示SSL认证问题',
                    description: 'SSL认证问题',
                    content: 'JDK8中默认禁用了TLS1.1和TLS1协议',
                  },
                ],
              },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        }
        return new Response('not found', { status: 404 });
      },
    };

    // 1. Search VastbaseG100 -> getDocContent
    const g100Out = await lookupOfficialDocs(
      { engine: 'vastbase', query: 'vb_ctl', book: 'vastbaseg100' },
      config,
      undefined,
      deps,
    );
    assert.match(g100Out, /文档: VastbaseG100 V2\.2\.15/);
    assert.match(g100Out, /https:\/\/docs\.vastdata\.com\.cn\/zh_CN\/VastbaseG100\/V2\.2\.15\/1\/e1b847876be44a0e91b845127399c43d/);
    assert.match(g100Out, /vb_ctl status -D \$PGDATA/);

    // 2. Human SPA directUrl rewrite -> getDocContent API
    const directOut = await lookupOfficialDocs(
      {
        engine: 'vastbase',
        query: 'openGauss',
        directUrl: 'https://docs.vastdata.com.cn/zh_CN/VastbaseG100/V2.2.15/1/5e69c6c52baf495fa711a525d1336bd6',
      },
      config,
      undefined,
      deps,
    );
    assert.match(directOut, /基于 openGauss 内核/);
    assert.match(directOut, /来源: https:\/\/docs\.vastdata\.com\.cn\/zh_CN\/VastbaseG100\/V2\.2\.15\/1\/5e69c6c52baf495fa711a525d1336bd6/);

    // 3. Product root directUrl -> searchPage with snippet fallback when getDocContent returns 404
    const exbaseOut = await lookupOfficialDocs(
      {
        engine: 'vastbase',
        query: 'SSL认证',
        directUrl: 'https://docs.vastdata.com.cn/zh_CN/exBase/V4.12/1',
      },
      config,
      undefined,
      deps,
    );
    assert.match(exbaseOut, /文档: exBase V4\.12/);
    assert.match(exbaseOut, /JDK8中默认禁用了TLS1\.1和TLS1协议/);
    assert.match(exbaseOut, /\(snippet\)/);

    // 4. CJK section slicing
    const longCjk =
      '## 简介\n' +
      '常规介绍内容。'.repeat(200) +
      '\n## 常见故障\n磁盘满清理后配置库无法启动，请按官方文档恢复。';
    const slicedCjk = sliceMarkdownByQuery(longCjk, '磁盘满清理', 300);
    assert.match(slicedCjk, /磁盘满清理后配置库无法启动/);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('apply registers compliant db_official_doc_lookup tool contract', async () => {
  assert.equal(pluginName, 'db-advisor');
  assert.deepEqual([...pluginInject], ['tools']);

  let registered;
  let effectRegistered = false;
  const mockCtx = {
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    tools: {
      register(def) {
        registered = def;
        return () => {};
      },
    },
    effect() {
      effectRegistered = true;
      return async () => {};
    },
  };

  await apply(mockCtx, { timeoutMs: 5000 });
  assert.ok(registered);
  assert.equal(effectRegistered, true);
  assert.equal(registered.name, 'db_official_doc_lookup');
  assert.equal(registered.host, 'independent');
  assert.equal(registered.timeoutMs, 15000);
  assert.equal(registered.isConcurrencySafe({}), true);
  assert.equal(typeof registered.presentCall, 'function');
  assert.equal(typeof registered.presentResult, 'function');

  // Verify 0.4.0-rc.1 pure replay-safe tool presenters
  const callView = presentLookupCall({ engine: 'oracle', version: '19', book: 'errmg', query: 'ORA-08104' });
  assert.deepEqual(callView, {
    card: 'generic',
    kind: 'fetch',
    title: 'Official Doc Lookup · oracle 19 (errmg) · ORA-08104',
    rawInput: 'ORA-08104',
  });
  const directCallView = presentLookupCall({
    engine: 'vastbase',
    query: 'vb_ctl',
    directUrl: 'https://docs.vastdata.com.cn/zh_CN/VastbaseG100/V2.2.15/1/e1b847876be44a0e91b845127399c43d',
  });
  assert.equal(
    directCallView?.rawInput,
    'https://docs.vastdata.com.cn/zh_CN/VastbaseG100/V2.2.15/1/e1b847876be44a0e91b845127399c43d',
  );
  assert.equal(presentLookupCall(null), undefined);
  assert.equal(presentLookupCall('invalid'), undefined);
  assert.equal(presentLookupCall({ engine: 'sqlite', query: 'foo' }), undefined);
  assert.equal(presentLookupCall({ engine: 'oracle', query: '   ' }), undefined);

  assert.deepEqual(
    presentLookupResult(
      { engine: 'oracle', query: 'ORA-08104' },
      { content: [{ type: 'text', text: '来源: https://docs.oracle.com/... (cache)' }], isError: false },
    ),
    { card: 'generic', title: 'Official Doc Lookup · oracle · ORA-08104 [cache]' },
  );
  assert.deepEqual(
    presentLookupResult(
      { engine: 'oracle', query: 'ORA-08104' },
      { content: [{ type: 'text', text: '[db_official_doc_lookup] 未能实时获取匹配的官方文档原文。' }], isError: false },
    ),
    { card: 'generic', title: 'Official Doc Lookup · oracle · ORA-08104 [degraded]' },
  );
  assert.deepEqual(
    presentLookupResult(
      { engine: 'oracle', query: 'ORA-08104' },
      { content: [{ type: 'text', text: 'boom' }], isError: true },
    ),
    { card: 'generic', title: 'Official Doc Lookup · oracle · ORA-08104 [error]' },
  );
  assert.equal(presentLookupResult({ engine: 'bad', query: 'x' }, { content: [], isError: false }), undefined);
  assert.equal(registered.parameters.type, 'object');
  assert.deepEqual(registered.parameters.required, ['engine', 'query']);
  assert.deepEqual(registered.output.schema, { type: 'string' });
  assert.deepEqual(registered.output.render({}, 'hello'), [{ type: 'text', text: 'hello' }]);

  const controller = new AbortController();
  await assert.rejects(
    () => registered.execute({ engine: 'sqlite', query: 'foo' }, { signal: controller.signal }),
    /engine/,
  );
  await assert.rejects(
    () => registered.execute({ engine: 'oracle', query: '   ' }, { signal: controller.signal }),
    /query/,
  );
  await assert.rejects(
    () =>
      registered.execute(
        { engine: 'oracle', query: 'ORA-00942', book: 'invalid' },
        { signal: controller.signal },
      ),
    /book/,
  );

  assert.ok(MAX_OUTPUT_CHARS >= 4000 && MAX_OUTPUT_CHARS <= 6000);
});

test('all 12 skills exist flat with valid frontmatter, safety tags, and degradation notice', async () => {
  const skillsDir = path.join(ROOT, 'skills');
  const entries = await fs.readdir(skillsDir, { withFileTypes: true });
  const dirNames = entries.filter((e) => e.isDirectory()).map((e) => e.name).sort();
  assert.deepEqual(dirNames, [...EXPECTED_SKILLS].sort());

  for (const dirName of dirNames) {
    assert.match(dirName, /^[a-z0-9]+(?:-[a-z0-9]+)*$/);
    const fullDir = path.join(skillsDir, dirName);
    const children = await fs.readdir(fullDir, { withFileTypes: true });
    // Enforce flat skill layout (no nested subdirectories holding hidden SKILL.md)
    assert.equal(
      children.some((c) => c.isDirectory()),
      false,
      `${dirName} must not contain nested subdirectories`,
    );

    const skillPath = path.join(fullDir, 'SKILL.md');
    const content = await fs.readFile(skillPath, 'utf8');
    const fmMatch = content.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n/);
    assert.ok(fmMatch, `${dirName}/SKILL.md missing YAML frontmatter`);

    const fm = fmMatch[1];
    const nameMatch = fm.match(/^name:\s*(.+)$/m);
    const descMatch = fm.match(/^description:\s*"([^"]+)"$/m);
    assert.ok(nameMatch, `${dirName}/SKILL.md missing frontmatter name`);
    assert.ok(descMatch, `${dirName}/SKILL.md description must be double-quoted single line`);
    assert.equal(nameMatch[1].trim(), dirName, `${dirName}/SKILL.md name must match folder`);
    assert.ok(descMatch[1].length <= 500, `${dirName}/SKILL.md description exceeds 500 chars`);

    assert.match(content, /db_official_doc_lookup/, `${dirName} must invoke db_official_doc_lookup`);
    assert.match(content, /\[只读\]/, `${dirName} missing [只读] label`);
    assert.match(content, /\[变更\]/, `${dirName} missing [变更] label`);
    assert.match(content, /\[高危\]/, `${dirName} missing [高危] label`);
    assert.ok(
      content.includes(DEGRADATION_CLAUSE),
      `${dirName} missing verbatim degradation clause`,
    );
  }
});

test('package.json satisfies 0.4.0-rc.1 DshPackageManifest, exports, locales, icon, and cordis.patch.yml', async () => {
  const req = createRequire(import.meta.url);
  const resolvedPkgPath = req.resolve('dsh-plugin-db-advisor/package.json', { paths: [ROOT] });
  assert.equal(resolvedPkgPath, path.join(ROOT, 'package.json'));

  const pkg = JSON.parse(await fs.readFile(resolvedPkgPath, 'utf8'));
  assert.equal(pkg.version, '0.2.0');
  assert.equal(pkg.exports['./package.json'], './package.json');
  assert.equal(pkg.exports['./locale/*.json'], './locale/*.json');
  assert.equal(pkg.exports['./icon'], './icon.svg');
  assert.equal(pkg.icon, './icon.svg');
  assert.equal(pkg.dsh.manifestVersion, 1);
  assert.equal(pkg.dsh.bundle.patch, './cordis.patch.yml');
  assert.equal(pkg.dsh.bundle.listedByDefault, true);
  assert.equal(pkg.dsh.compatibility, undefined);
  assert.match(pkg.engines.dsh, /0\.4\.0-0/);

  // Resolve exported icon and locale files
  const iconPath = req.resolve('dsh-plugin-db-advisor/icon', { paths: [ROOT] });
  assert.equal(iconPath, path.join(ROOT, 'icon.svg'));
  const iconStat = await fs.stat(iconPath);
  assert.ok(iconStat.isFile() && iconStat.size > 0 && iconStat.size <= 256 * 1024);

  for (const lang of ['en', 'zh']) {
    const localePath = req.resolve(`dsh-plugin-db-advisor/locale/${lang}.json`, { paths: [ROOT] });
    const locale = JSON.parse(await fs.readFile(localePath, 'utf8'));
    assert.equal(typeof locale.meta?.title, 'string');
    assert.ok(locale.meta.title.trim().length > 0);
    assert.equal(typeof locale.meta?.description, 'string');
    assert.ok(locale.meta.description.trim().length > 0);
    assert.equal(locale.meta?.detail, 'README.md');
  }

  const patch = await fs.readFile(path.join(ROOT, 'cordis.patch.yml'), 'utf8');
  assert.match(patch, /id:\s*db-advisor/);
  assert.match(patch, /id:\s*db-advisor-skills/);
  assert.match(patch, /@deepseek-ai\/dsh-skill-filesystem/);
  assert.match(patch, /providerName:\s*db-advisor/);
  assert.match(patch, /includeDefaultRoots:\s*false/);
  assert.match(patch, /dsh-plugin-db-advisor\/package\.json/);
});
