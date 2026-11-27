/**
 * Types for lib/auth.mjs (standalone OAuth; see that file for details).
 */

/** Credential-store shape. `access` is the bearer token used on the wire. */
export interface AntigravityCredentials {
  access: string;
  refresh: string;
  expires: number;
  projectId?: string;
  email?: string;
}

export declare const REDIRECT_URI: string;
export declare const AUTH_URL: string;
export declare const TOKEN_URL: string;
export declare const OAUTH_CALLBACK_TIMEOUT_MS: number;
export declare const SCOPES: string[];

export declare function authFilePath(): string;
export declare function loadCredentials(): AntigravityCredentials | undefined;
export declare function saveCredentials(credentials: AntigravityCredentials): void;
export declare function clearCredentials(): void;

/** Refresh when inside the 5-minute skew window (or `force`), persisting the result. */
export declare function ensureFreshCredentials(
  credentials: AntigravityCredentials,
  options?: { force?: boolean },
): Promise<AntigravityCredentials>;

/** Fresh credentials for a search call, or null when nothing is stored. */
export declare function credentialsForSearch(): Promise<AntigravityCredentials | null>;

export declare function loginAntigravity(options?: {
  onAuthUrl?: (authUrl: string) => void;
  mode?: "browser" | "paste";
}): Promise<AntigravityCredentials>;

export declare function parsePastedCallback(
  raw: string,
  expectedState: string,
): { code: string; state: string };
