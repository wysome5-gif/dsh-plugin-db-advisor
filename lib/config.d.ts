export type DbEngine = 'oracle' | 'mysql' | 'mariadb' | 'postgres';
export type IpFamily = 'auto' | 'ipv4' | 'ipv6';
export declare const IP_FAMILIES: readonly IpFamily[];
export type OracleBook = 'errmg' | 'sqlrf' | 'arpls' | 'sutil' | 'refrn' | 'cwadd' | 'racad' | 'ostmg';
export declare const SUPPORTED_ENGINES: readonly DbEngine[];
export declare const ORACLE_BOOKS: readonly OracleBook[];
export declare const DEFAULT_ALLOWED_DOMAINS: readonly string[];
export interface Config {
    defaultOracleVersion: string;
    defaultMysqlVersion: string;
    defaultMariadbVersion: string;
    defaultPostgresVersion: string;
    timeoutMs: number;
    cacheDir: string;
    indexTtlHours: number;
    pageTtlHours: number;
    ipFamily: IpFamily;
    allowedDomains: string[];
}
export type PartialConfig = Partial<Config>;
export declare function resolveCacheDir(cacheDir: string): string;
export declare function resolveConfig(raw?: PartialConfig): Config;
