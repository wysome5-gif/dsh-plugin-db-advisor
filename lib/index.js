import { ORACLE_BOOKS, SUPPORTED_ENGINES, resolveConfig, } from './config.js';
import { lookupOfficialDocs } from './fetcher.js';
export const name = 'db-advisor';
export const inject = ['tools'];
export { resolveConfig, lookupOfficialDocs };
function parseLookupArgs(rawArgs) {
    if (rawArgs === null || typeof rawArgs !== 'object' || Array.isArray(rawArgs)) {
        throw new Error('db_official_doc_lookup: arguments must be an object');
    }
    const args = rawArgs;
    const engine = args.engine;
    if (typeof engine !== 'string' || !SUPPORTED_ENGINES.includes(engine)) {
        throw new Error(`db_official_doc_lookup: "engine" must be one of ${SUPPORTED_ENGINES.join(' | ')}`);
    }
    const query = args.query;
    if (typeof query !== 'string' || query.trim().length === 0) {
        throw new Error('db_official_doc_lookup: "query" must be a non-empty string');
    }
    let version;
    if (args.version !== undefined) {
        if (typeof args.version !== 'string') {
            throw new Error('db_official_doc_lookup: "version" must be a string when provided');
        }
        const v = args.version.trim();
        if (v.length > 0)
            version = v;
    }
    let book;
    if (args.book !== undefined) {
        if (typeof args.book !== 'string' || !ORACLE_BOOKS.includes(args.book)) {
            throw new Error(`db_official_doc_lookup: "book" must be one of ${ORACLE_BOOKS.join(' | ')}`);
        }
        book = args.book;
    }
    let directUrl;
    if (args.directUrl !== undefined) {
        if (typeof args.directUrl !== 'string') {
            throw new Error('db_official_doc_lookup: "directUrl" must be a string when provided');
        }
        const u = args.directUrl.trim();
        if (u.length > 0)
            directUrl = u;
    }
    return {
        engine: engine,
        query: query.trim(),
        ...(version !== undefined ? { version } : {}),
        ...(book !== undefined ? { book } : {}),
        ...(directUrl !== undefined ? { directUrl } : {}),
    };
}
export async function apply(ctx, rawConfig = {}) {
    const config = resolveConfig(rawConfig);
    const dispose = ctx.tools.register({
        name: 'db_official_doc_lookup',
        description: '仅在可信数据库官方文档站点（Oracle/MySQL/MariaDB/PostgreSQL 白名单域名）检索或直连抓取具体错误码、参数与维护手册原文。',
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
                    description: '必须为英文官方术语或标准错误码（如 ORA-08104、skip-grant-tables、AccessExclusiveLock）',
                },
                version: {
                    type: 'string',
                    description: '可选版本号，默认 oracle=19 / mysql=8.0 / mariadb=11.4 / postgres=16',
                },
                book: {
                    type: 'string',
                    enum: [...ORACLE_BOOKS],
                    description: '可选，Oracle 手册代号：errmg | sqlrf | arpls | sutil | refrn | cwadd | racad | ostmg',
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
            render: (_args, value) => [{ type: 'text', text: String(value) }],
        },
        host: 'independent',
        timeoutMs: config.timeoutMs * 3,
        isConcurrencySafe: () => true,
        async execute(rawArgs, exec) {
            const params = parseLookupArgs(rawArgs);
            return lookupOfficialDocs(params, config, exec.signal);
        },
    });
    if (typeof ctx.effect === 'function') {
        ctx.effect(() => dispose, 'dsh-plugin-db-advisor: db_official_doc_lookup');
    }
}
//# sourceMappingURL=index.js.map