import type { ClientRequest, IncomingMessage } from 'node:http';
import https from 'node:https';
import { type Config, type DbEngine, type DocBook, type IpFamily } from './config.js';
export declare const MAX_RESPONSE_BYTES: number;
export declare const MAX_REDIRECTS = 5;
export declare const MAX_OUTPUT_CHARS = 5600;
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
export type HttpsRequestFn = (options: https.RequestOptions, callback: (res: IncomingMessage) => void) => ClientRequest;
export interface FetcherDeps {
    fetchImpl?: typeof fetch;
    httpsRequestImpl?: HttpsRequestFn;
    dnsLookup?: (hostname: string) => Promise<DnsAddress[]>;
    now?: () => number;
}
interface MariaDbDocEntry {
    title: string;
    url: string;
    description: string;
}
export declare function isPrivateOrReservedIp(ip: string): boolean;
export declare function validateOfficialUrl(rawUrl: string, allowedDomains: readonly string[]): URL;
export declare function selectConnectAddresses(addresses: readonly DnsAddress[], ipFamily: IpFamily): DnsAddress[];
export declare function scoreTextMatch(text: string, query: string): number;
export declare function sliceMarkdownByQuery(markdown: string, query: string, maxChars?: number): string;
export declare function extractOracleErrorSection(htmlOrText: string, errorCode: string): string | undefined;
export declare function parseMariaDbLlmsTxt(content: string, allowedDomains: readonly string[]): MariaDbDocEntry[];
export declare function normalizeVastbaseVersion(version: string): string;
export declare function resolveVastdataProduct(params: LookupParams, config: Config): {
    productCode: 'VastbaseG100' | 'exBase';
    version: string;
};
export declare function lookupOfficialDocs(params: LookupParams, config: Config, callerSignal?: AbortSignal, deps?: FetcherDeps): Promise<string>;
export {};
