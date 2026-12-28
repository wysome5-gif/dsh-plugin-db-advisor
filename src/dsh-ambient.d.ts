/**
 * Minimal ambient contracts matching DeepSeek Harness 0.3.x / 0.4.0-rc.1 runtime APIs
 * (`@deepseek-ai/cordis` and `@deepseek-ai/dsh-tools`).
 */

export interface DshLogger {
  info(...args: unknown[]): void;
  warn(...args: unknown[]): void;
  error(...args: unknown[]): void;
  debug(...args: unknown[]): void;
}

export interface DshContentBlock {
  readonly type: 'text';
  readonly text: string;
}

export type DshToolCallKind =
  | 'read'
  | 'edit'
  | 'delete'
  | 'move'
  | 'search'
  | 'execute'
  | 'fetch'
  | 'other';

export interface DshGenericCallView {
  readonly card: 'generic';
  readonly title: string;
  readonly kind?: DshToolCallKind;
  readonly rawInput?: unknown;
  readonly content?: DshContentBlock[];
}

export interface DshToolResult {
  readonly content: DshContentBlock[];
  readonly isError: boolean;
  readonly meta?: unknown;
}

export interface DshGenericResultView {
  readonly card: 'generic';
  readonly title?: string;
  readonly content?: DshContentBlock[];
}

export interface DshToolOutputDefinition {
  readonly schema: Record<string, unknown>;
  render(args: unknown, value: unknown): DshContentBlock[];
  presentationMeta?(args: unknown, value: unknown): unknown;
}

export interface DshToolRunContext {
  readonly callId?: string;
  readonly name?: string;
  readonly arguments?: unknown;
  readonly signal: AbortSignal;
}

export interface DshToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly parameters: Record<string, unknown>;
  readonly output: DshToolOutputDefinition;
  readonly timeoutMs?: number;
  readonly host?: 'bound' | 'explicit' | 'independent';
  isConcurrencySafe?(args: unknown): boolean;
  presentCall?(args: unknown): DshGenericCallView | undefined;
  presentResult?(args: unknown, result: DshToolResult): DshGenericResultView | undefined;
  execute(args: unknown, exec: DshToolRunContext): Promise<unknown>;
}

export interface DshToolsService {
  register(tool: DshToolDefinition): () => void;
}

export interface DshContext {
  readonly logger: DshLogger;
  readonly tools: DshToolsService;
  get?<T = unknown>(name: string): T | undefined;
  effect?(fn: () => (() => void | Promise<void>) | void, label?: string): () => Promise<void>;
}
