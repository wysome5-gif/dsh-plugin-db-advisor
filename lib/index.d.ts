import { DOC_BOOKS, ORACLE_BOOKS, resolveConfig, type Config, type DbEngine, type DocBook, type IpFamily, type OracleBook, type PartialConfig, type VastbaseBook } from './config.js';
import type { DshContext } from './dsh-ambient.d.ts';
import { lookupOfficialDocs, type LookupParams } from './fetcher.js';
export declare const name = "db-advisor";
export declare const inject: readonly ["tools"];
export type { Config, PartialConfig, DbEngine, IpFamily, OracleBook, VastbaseBook, DocBook, LookupParams, };
export { resolveConfig, lookupOfficialDocs, ORACLE_BOOKS, DOC_BOOKS };
export declare function apply(ctx: DshContext, rawConfig?: PartialConfig): Promise<void>;
