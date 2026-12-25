import os from 'node:os';
import path from 'node:path';

export type DbEngine = 'oracle' | 'mysql' | 'mariadb' | 'postgres' | 'vastbase';

export type IpFamily = 'auto' | 'ipv4' | 'ipv6';

export const IP_FAMILIES: readonly IpFamily[] = Object.freeze([
  'auto',
  'ipv4',
  'ipv6',
]);

export type OracleBook =
  | 'errmg'
  | 'sqlrf'
  | 'arpls'
  | 'sutil'
  | 'refrn'
  | 'cwadd'
  | 'racad'
  | 'ostmg';

export type VastbaseBook = 'vastbaseg100' | 'exbase';

export type DocBook = OracleBook | VastbaseBook;

export const SUPPORTED_ENGINES: readonly DbEngine[] = Object.freeze([
  'oracle',
  'mysql',
  'mariadb',
  'postgres',
  'vastbase',
]);

export const ORACLE_BOOKS: readonly OracleBook[] = Object.freeze([
  'errmg',
  'sqlrf',
  'arpls',
  'sutil',
  'refrn',
  'cwadd',
  'racad',
  'ostmg',
]);

export const VASTBASE_BOOKS: readonly VastbaseBook[] = Object.freeze([
  'vastbaseg100',
  'exbase',
]);

export const DOC_BOOKS: readonly DocBook[] = Object.freeze([
  ...ORACLE_BOOKS,
  ...VASTBASE_BOOKS,
]);

export const DEFAULT_ALLOWED_DOMAINS: readonly string[] = Object.freeze([
  'docs.oracle.com',
  'dev.mysql.com',
  'mariadb.com',
  'www.postgresql.org',
  'docs.vastdata.com.cn',
]);

export interface Config {
  defaultOracleVersion: string;
  defaultMysqlVersion: string;
  defaultMariadbVersion: string;
  defaultPostgresVersion: string;
  defaultVastbaseVersion: string;
  defaultExbaseVersion: string;
  timeoutMs: number;
  cacheDir: string;
  indexTtlHours: number;
  pageTtlHours: number;
  ipFamily: IpFamily;
  allowedDomains: string[];
}

export type PartialConfig = Partial<Config>;

function assertPositiveFinite(name: string, value: unknown, fallback: number): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new Error(`db-advisor: ${name} must be a positive finite number`);
  }
  return value;
}

function normalizeString(name: string, value: unknown, fallback: string): string {
  if (value === undefined) return fallback;
  if (typeof value !== 'string') {
    throw new Error(`db-advisor: ${name} must be a string`);
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    throw new Error(`db-advisor: ${name} must not be empty`);
  }
  return trimmed;
}

function normalizeDomains(domains: unknown): string[] {
  if (domains === undefined) return [...DEFAULT_ALLOWED_DOMAINS];
  if (!Array.isArray(domains) || domains.length === 0) {
    throw new Error('db-advisor: allowedDomains must be a non-empty array of hostnames');
  }
  const normalized: string[] = [];
  for (const entry of domains) {
    if (typeof entry !== 'string') {
      throw new Error('db-advisor: allowedDomains entries must be strings');
    }
    const host = entry.trim().toLowerCase().replace(/\.$/, '');
    if (host.length === 0 || host.includes('/') || host.includes(':') || host.includes('*')) {
      throw new Error(`db-advisor: invalid domain entry "${entry}"`);
    }
    if (!normalized.includes(host)) {
      normalized.push(host);
    }
  }
  return normalized;
}

export function resolveCacheDir(cacheDir: string): string {
  const trimmed = cacheDir.trim();
  if (trimmed === '~') return os.homedir();
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.join(os.homedir(), trimmed.slice(2));
  }
  return path.resolve(trimmed);
}

function normalizeIpFamily(value: unknown): IpFamily {
  if (value === undefined) return 'ipv4';
  if (typeof value !== 'string' || !IP_FAMILIES.includes(value as IpFamily)) {
    throw new Error(`db-advisor: ipFamily must be one of ${IP_FAMILIES.join(' | ')}`);
  }
  return value as IpFamily;
}

export function resolveConfig(raw: PartialConfig = {}): Config {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('db-advisor: config must be an object');
  }
  return {
    defaultOracleVersion: normalizeString('defaultOracleVersion', raw.defaultOracleVersion, '19'),
    defaultMysqlVersion: normalizeString('defaultMysqlVersion', raw.defaultMysqlVersion, '8.0'),
    defaultMariadbVersion: normalizeString('defaultMariadbVersion', raw.defaultMariadbVersion, '11.4'),
    defaultPostgresVersion: normalizeString('defaultPostgresVersion', raw.defaultPostgresVersion, '16'),
    defaultVastbaseVersion: normalizeString('defaultVastbaseVersion', raw.defaultVastbaseVersion, 'V2.2.15'),
    defaultExbaseVersion: normalizeString('defaultExbaseVersion', raw.defaultExbaseVersion, 'V4.12'),
    timeoutMs: assertPositiveFinite('timeoutMs', raw.timeoutMs, 12000),
    cacheDir: normalizeString('cacheDir', raw.cacheDir, '~/.cache/dsh-plugin-db-advisor'),
    indexTtlHours: assertPositiveFinite('indexTtlHours', raw.indexTtlHours, 168),
    pageTtlHours: assertPositiveFinite('pageTtlHours', raw.pageTtlHours, 48),
    ipFamily: normalizeIpFamily(raw.ipFamily),
    allowedDomains: normalizeDomains(raw.allowedDomains),
  };
}
