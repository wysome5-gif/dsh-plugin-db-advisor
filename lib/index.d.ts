import { resolveConfig, type Config, type DbEngine, type IpFamily, type OracleBook, type PartialConfig } from './config.js';
import type { DshContext } from './dsh-ambient.d.ts';
import { lookupOfficialDocs, type LookupParams } from './fetcher.js';
export declare const name = "db-advisor";
export declare const inject: readonly ["tools"];
export type { Config, PartialConfig, DbEngine, IpFamily, OracleBook, LookupParams };
export { resolveConfig, lookupOfficialDocs };
export declare function apply(ctx: DshContext, rawConfig?: PartialConfig): Promise<void>;
