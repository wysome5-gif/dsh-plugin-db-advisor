import type { DbEngine } from './config.js';
export interface HtmlTextNode {
    kind: 'text';
    value: string;
}
export interface HtmlElementNode {
    kind: 'element';
    tag: string;
    attrs: Record<string, string>;
    children: HtmlNode[];
}
export type HtmlNode = HtmlTextNode | HtmlElementNode;
export interface ExtractedLink {
    href: string;
    title: string;
}
export declare function decodeHtmlEntities(input: string): string;
export declare function parseHtml(html: string): HtmlElementNode;
export declare function renderHtmlToMarkdown(html: string, engine: DbEngine): string;
export declare function extractHtmlLinks(html: string): ExtractedLink[];
export declare function renderVastdataDocJson(jsonText: string): string;
