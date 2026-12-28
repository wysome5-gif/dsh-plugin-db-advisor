import { DOC_BOOKS, ORACLE_BOOKS, SUPPORTED_ENGINES, resolveConfig, } from './config.js';
import { lookupOfficialDocs } from './fetcher.js';
export const name = 'db-advisor';
export const inject = ['tools'];
export { resolveConfig, lookupOfficialDocs, ORACLE_BOOKS, DOC_BOOKS };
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
        if (typeof args.book !== 'string' || !DOC_BOOKS.includes(args.book)) {
            throw new Error(`db_official_doc_lookup: "book" must be one of ${DOC_BOOKS.join(' | ')}`);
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
function tryParseLookupArgs(rawArgs) {
    try {
        return parseLookupArgs(rawArgs);
    }
    catch {
        return undefined;
    }
}
function formatLookupSummary(params) {
    const scopeParts = [params.engine];
    if (params.version)
        scopeParts.push(params.version);
    if (params.book)
        scopeParts.push(`(${params.book})`);
    const queryPreview = params.query.length > 60 ? `${params.query.slice(0, 57)}...` : params.query;
    return `${scopeParts.join(' ')} · ${queryPreview}`;
}
export function presentLookupCall(rawArgs) {
    const params = tryParseLookupArgs(rawArgs);
    if (!params)
        return undefined;
    return {
        card: 'generic',
        kind: 'fetch',
        title: `Official Doc Lookup · ${formatLookupSummary(params)}`,
        rawInput: params.directUrl ?? params.query,
    };
}
export function presentLookupResult(rawArgs, result) {
    const params = tryParseLookupArgs(rawArgs);
    if (!params)
        return undefined;
    const text = Array.isArray(result?.content)
        ? result.content
            .map((block) => (block && block.type === 'text' && typeof block.text === 'string' ? block.text : ''))
            .join('\n')
        : '';
    let statusSuffix = '';
    if (result?.isError) {
        statusSuffix = ' [error]';
    }
    else if (text.includes('未能实时获取')) {
        statusSuffix = ' [degraded]';
    }
    else if (text.includes('(cache)')) {
        statusSuffix = ' [cache]';
    }
    return {
        card: 'generic',
        title: `Official Doc Lookup · ${formatLookupSummary(params)}${statusSuffix}`,
    };
}
export async function apply(ctx, rawConfig = {}) {
    const config = resolveConfig(rawConfig);
    const dispose = ctx.tools.register({
        name: 'db_official_doc_lookup',
        description: '仅在可信数据库官方文档站点（Oracle/MySQL/MariaDB/PostgreSQL/Vastbase G100/exBase 白名单域名）检索或直连抓取具体错误码、参数与维护手册原文。',
        parameters: {
            type: 'object',
            properties: {
                engine: {
                    type: 'string',
                    enum: [...SUPPORTED_ENGINES],
                    description: '数据库引擎：oracle | mysql | mariadb | postgres | vastbase',
                },
                query: {
                    type: 'string',
                    description: 'Oracle/MySQL/MariaDB/PostgreSQL 请传英文官方术语或标准错误码（如 ORA-08104、skip-grant-tables、AccessExclusiveLock）；Vastbase G100 / exBase 可传中文或英文官方术语、命令或报错词（如 vb_ctl、HAS、WDR、exBase、SSL认证）',
                },
                version: {
                    type: 'string',
                    description: '可选版本号，默认 oracle=19 / mysql=8.0 / mariadb=11.4 / postgres=16 / vastbase=V2.2.15（exBase 默认 V4.12）',
                },
                book: {
                    type: 'string',
                    enum: [...DOC_BOOKS],
                    description: '可选，Oracle 手册代号（errmg | sqlrf | arpls | sutil | refrn | cwadd | racad | ostmg）或 Vastdata 产品代号（vastbaseg100 | exbase）',
                },
                directUrl: {
                    type: 'string',
                    description: '可选，已知白名单权威文档 URL 时跳过检索直接抓取正文（支持 docs.vastdata.com.cn 页面 URL 自动转为官方内容 API）',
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
        presentCall: presentLookupCall,
        presentResult: presentLookupResult,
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