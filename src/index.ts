import {
  ORACLE_BOOKS,
  SUPPORTED_ENGINES,
  resolveConfig,
  type Config,
  type DbEngine,
  type IpFamily,
  type OracleBook,
  type PartialConfig,
} from './config.js';
import type { DshContext, DshToolRunContext } from './dsh-ambient.d.ts';
import { lookupOfficialDocs, type LookupParams } from './fetcher.js';

export const name = 'db-advisor';
export const inject = ['tools'] as const;

export type { Config, PartialConfig, DbEngine, IpFamily, OracleBook, LookupParams };
export { resolveConfig, lookupOfficialDocs };

function parseLookupArgs(rawArgs: unknown): LookupParams {
  if (rawArgs === null || typeof rawArgs !== 'object' || Array.isArray(rawArgs)) {
    throw new Error('db_official_doc_lookup: arguments must be an object');
  }
  const args = rawArgs as Record<string, unknown>;

  const engine = args.engine;
  if (typeof engine !== 'string' || !SUPPORTED_ENGINES.includes(engine as DbEngine)) {
    throw new Error(
      `db_official_doc_lookup: "engine" must be one of ${SUPPORTED_ENGINES.join(' | ')}`,
    );
  }

  const query = args.query;
  if (typeof query !== 'string' || query.trim().length === 0) {
    throw new Error('db_official_doc_lookup: "query" must be a non-empty string');
  }

  let version: string | undefined;
  if (args.version !== undefined) {
    if (typeof args.version !== 'string') {
      throw new Error('db_official_doc_lookup: "version" must be a string when provided');
    }
    const v = args.version.trim();
    if (v.length > 0) version = v;
  }

  let book: OracleBook | undefined;
  if (args.book !== undefined) {
    if (typeof args.book !== 'string' || !ORACLE_BOOKS.includes(args.book as OracleBook)) {
      throw new Error(
        `db_official_doc_lookup: "book" must be one of ${ORACLE_BOOKS.join(' | ')}`,
      );
    }
    book = args.book as OracleBook;
  }

  let directUrl: string | undefined;
  if (args.directUrl !== undefined) {
    if (typeof args.directUrl !== 'string') {
      throw new Error('db_official_doc_lookup: "directUrl" must be a string when provided');
    }
    const u = args.directUrl.trim();
    if (u.length > 0) directUrl = u;
  }

  return {
    engine: engine as DbEngine,
    query: query.trim(),
    ...(version !== undefined ? { version } : {}),
    ...(book !== undefined ? { book } : {}),
    ...(directUrl !== undefined ? { directUrl } : {}),
  };
}

export async function apply(ctx: DshContext, rawConfig: PartialConfig = {}): Promise<void> {
  const config = resolveConfig(rawConfig);

  const dispose = ctx.tools.register({
    name: 'db_official_doc_lookup',
    description:
      '仅在可信数据库官方文档站点（Oracle/MySQL/MariaDB/PostgreSQL 白名单域名）检索或直连抓取具体错误码、参数与维护手册原文。',
    parameters: {
      type: 'object',
      properties: {
        engine: {
          type: 'string',
          enum: [...SUPPORTED_ENGINES],
          description: '数据库引擎：oracle | mysql | mariadb | postgres',
        },
        query: {
          type: 'string',
          description:
            '必须为英文官方术语或标准错误码（如 ORA-08104、skip-grant-tables、AccessExclusiveLock）',
        },
        version: {
          type: 'string',
          description: '可选版本号，默认 oracle=19 / mysql=8.0 / mariadb=11.4 / postgres=16',
        },
        book: {
          type: 'string',
          enum: [...ORACLE_BOOKS],
          description:
            '可选，Oracle 手册代号：errmg | sqlrf | arpls | sutil | refrn | cwadd | racad | ostmg',
        },
        directUrl: {
          type: 'string',
          description: '可选，已知白名单权威文档 URL 时跳过检索直接抓取正文',
        },
      },
      required: ['engine', 'query'],
    },
    output: {
      schema: { type: 'string' },
      render: (_args: unknown, value: unknown) => [{ type: 'text', text: String(value) }],
    },
    host: 'independent',
    timeoutMs: config.timeoutMs * 3,
    isConcurrencySafe: () => true,
    async execute(rawArgs: unknown, exec: DshToolRunContext): Promise<string> {
      const params = parseLookupArgs(rawArgs);
      return lookupOfficialDocs(params, config, exec.signal);
    },
  });

  if (typeof ctx.effect === 'function') {
    ctx.effect(() => dispose, 'dsh-plugin-db-advisor: db_official_doc_lookup');
  }
}
