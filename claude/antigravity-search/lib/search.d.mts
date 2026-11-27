/**
 * Types for lib/search.mjs (ported engine; see that file for details).
 */
export interface AntigravityWireCredentials {
  token: string;
  projectId: string;
}

export interface SearchOptions {
  query: string;
  instruction?: string;
  urls?: string[];
  thinking?: boolean;
}

export interface SearchSource {
  index?: number;
  title: string;
  url: string;
  resolvedUrl?: string;
  pageTitle?: string;
  label?: string;
}

export interface SearchSupport {
  text: string;
  startIndex?: number;
  endIndex?: number;
  partIndex?: number;
  sourceIndices: number[];
}

export interface SearchResult {
  text: string;
  sources: SearchSource[];
  queries: string[];
  parts?: Array<{ index: number; text: string }>;
  supports?: SearchSupport[];
}

export declare function executeAntigravitySearch(
  options: SearchOptions & { credentials: AntigravityWireCredentials; signal?: AbortSignal },
): Promise<string>;

export declare function buildSearchRequest(
  options: SearchOptions,
  model: string,
  projectId: string,
): Record<string, unknown>;

export declare function parseSearchResponse(data: unknown): SearchResult;
export declare function formatSearchResult(res: SearchResult): string;
export declare function sourceLabel(source: SearchSource): string;
export declare function isPrivateAddress(address: string): boolean;
export declare function redactSecrets(text: unknown): string;

export declare const DEFAULT_SEARCH_MODEL: string;
export declare const SEARCH_MODEL_FALLBACKS: string[];
export declare const SEARCH_SYSTEM_INSTRUCTION: string;

export declare function antigravityHeaders(token: string): Record<string, string>;
export declare function endpointCandidates(): string[];
export declare function defaultUserAgent(): string;
export declare function jsonOrTextError(text: string): string;
export declare function stableProjectId(seed: string): string;
export declare function defaultProjectId(seed?: string): string;
export declare function extractProjectId(data: unknown): string | undefined;
export declare function loadCodeAssist(token: string): Promise<string | undefined>;
