/**
 * Minimal ambient contracts matching DeepSeek Harness 0.3.0-rc.4 runtime APIs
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
