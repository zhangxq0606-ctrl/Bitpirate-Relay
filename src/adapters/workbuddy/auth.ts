import { RelayError } from "../../core/errors.js";

export interface WorkBuddyOAuthSite {
  id: "workbuddy-cn" | "workbuddy-intl";
  baseUrl: string;
  origin: string;
  authPlatform: "CLI" | "workbuddy-ai";
}

export const WORKBUDDY_CHINA_OAUTH_SITE: WorkBuddyOAuthSite = {
  id: "workbuddy-cn",
  baseUrl: "https://copilot.tencent.com",
  origin: "https://www.codebuddy.cn",
  authPlatform: "CLI",
};

export const WORKBUDDY_INTL_OAUTH_SITE: WorkBuddyOAuthSite = {
  id: "workbuddy-intl",
  baseUrl: "https://www.workbuddy.ai",
  origin: "https://www.workbuddy.ai",
  authPlatform: "workbuddy-ai",
};

const AUTH_TOKEN_PATH = "/v2/plugin/auth/token?state=";
const LOGIN_ACCOUNT_PATH = "/v2/plugin/login/account?state=";
const REFRESH_PATH = "/v2/plugin/auth/token/refresh";
const REFRESH_SKEW_SECONDS = 5 * 60;
const REFRESH_TIMEOUT_MS = 30_000;

export interface WorkBuddyCredential {
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
  domain?: string;
  uid?: string;
  enterpriseId?: string;
}

export interface WorkBuddyCredentialStore {
  readonly location?: string;
  /**
   * True when `version() === undefined` definitively proves no credential exists
   * (e.g., encrypted local file). False for external stores like macOS Keychain.
   */
  readonly versionTracksMissing?: boolean;
  load(): Promise<WorkBuddyCredential | undefined>;
  save(credential: WorkBuddyCredential): Promise<void>;
  delete?(): Promise<void>;
  version?(): Promise<string | undefined>;
  withRefreshLock?<T>(operation: (signal?: AbortSignal) => Promise<T>): Promise<T>;
}

export interface WorkBuddyCredentialProvider {
  getCredential(signal: AbortSignal, onRefreshWait?: (durationMs: number) => void): Promise<WorkBuddyCredential>;
  /**
   * Forces a single shared refresh after upstream rejected a still-unexpired
   * access token with HTTP 401. Never used for HTTP 403 account denials.
   */
  refreshRejected?(
    rejected: WorkBuddyCredential,
    signal: AbortSignal,
    onRefreshWait?: (durationMs: number) => void,
  ): Promise<WorkBuddyCredential>;
}

export interface OAuthLoginSession {
  state: string;
  authUrl: string;
  expiresAt: number;
}

interface ApiEnvelope {
  code?: number;
  msg?: string;
  data?: unknown;
}

interface OAuthTokenData {
  accessToken?: string;
  refreshToken?: string;
  expiresIn?: number;
  domain?: string;
}

interface OAuthAccountData {
  uid?: string;
  enterpriseId?: string;
}

export class WorkBuddyOAuthFlow {
  readonly #baseUrl: string;
  readonly #site: WorkBuddyOAuthSite;
  readonly #fetch: typeof fetch;
  readonly #cookies = new Map<string, string>();

  constructor(options: { site?: WorkBuddyOAuthSite; baseUrl?: string; fetch?: typeof fetch } = {}) {
    this.#site = options.site ?? WORKBUDDY_CHINA_OAUTH_SITE;
    this.#baseUrl = (options.baseUrl ?? this.#site.baseUrl).replace(/\/+$/, "");
    this.#fetch = options.fetch ?? fetch;
  }

  async start(signal?: AbortSignal): Promise<OAuthLoginSession> {
    const data = asRecord(
      await this.#request("POST", `/v2/plugin/auth/state?platform=${this.#site.authPlatform}`, signal, {}),
    );
    const state = stringValue(data.state);
    const authUrl = stringValue(data.authUrl);
    if (!state || !authUrl || !isHttpsUrl(authUrl)) {
      throw protocolError("WorkBuddy OAuth state response is incomplete");
    }
    return { state, authUrl, expiresAt: Date.now() + 5 * 60_000 };
  }

  async poll(session: OAuthLoginSession, signal?: AbortSignal): Promise<WorkBuddyCredential | undefined> {
    if (Date.now() >= session.expiresAt) {
      throw new RelayError({ code: "UPSTREAM_AUTH_FAILED", message: "WorkBuddy OAuth login expired", status: 401 });
    }

    let tokenData: OAuthTokenData;
    try {
      tokenData = asRecord(await this.#request("GET", `${AUTH_TOKEN_PATH}${encodeURIComponent(session.state)}`, signal));
    } catch (error) {
      if (error instanceof PendingOAuthError) return undefined;
      throw error;
    }
    if (!tokenData.accessToken) return undefined;

    let account: OAuthAccountData = {};
    try {
      account = asRecord(
        await this.#request("GET", `${LOGIN_ACCOUNT_PATH}${encodeURIComponent(session.state)}`, signal, undefined, {
          authorization: `Bearer ${tokenData.accessToken}`,
        }),
      );
    } catch {
      // Personal accounts can still call model endpoints without account metadata.
    }

    return compactCredential({
      accessToken: tokenData.accessToken,
      refreshToken: tokenData.refreshToken ?? "",
      expiresAt: nowSeconds() + positiveNumber(tokenData.expiresIn, 3600),
      ...(tokenData.domain ? { domain: tokenData.domain } : {}),
      ...(account.uid ? { uid: account.uid } : {}),
      ...(account.enterpriseId ? { enterpriseId: account.enterpriseId } : {}),
    });
  }

  async #request(
    method: "GET" | "POST",
    path: string,
    signal?: AbortSignal,
    body?: unknown,
    extraHeaders: Record<string, string> = {},
  ): Promise<unknown> {
    const headers: Record<string, string> = { ...oauthCompatibilityHeaders(this.#site), ...extraHeaders };
    const cookie = this.#cookieHeader();
    if (cookie) headers.cookie = cookie;

    let response: Response;
    try {
      response = await this.#fetch(`${this.#baseUrl}${path}`, {
        method,
        headers,
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        ...(signal === undefined ? {} : { signal }),
      });
    } catch (error) {
      throw upstreamUnavailable("WorkBuddy OAuth network request failed", error);
    }
    this.#captureCookies(response.headers);

    let envelope: ApiEnvelope;
    try {
      envelope = (await response.json()) as ApiEnvelope;
    } catch (error) {
      throw protocolError("WorkBuddy OAuth returned invalid JSON", error);
    }
    if (!response.ok) throw httpAuthError(response.status);
    if (envelope.code !== 0) {
      if (path.startsWith(AUTH_TOKEN_PATH)) throw new PendingOAuthError();
      throw new RelayError({
        code: "UPSTREAM_AUTH_FAILED",
        message: `WorkBuddy OAuth rejected the request (code ${envelope.code ?? "unknown"})`,
        status: 401,
      });
    }
    return envelope.data;
  }

  #captureCookies(headers: Headers): void {
    for (const rawCookie of headers.getSetCookie()) {
      const pair = rawCookie.split(";", 1)[0];
      if (!pair) continue;
      const separator = pair.indexOf("=");
      if (separator <= 0) continue;
      this.#cookies.set(pair.slice(0, separator).trim(), pair.slice(separator + 1).trim());
    }
  }

  #cookieHeader(): string {
    return [...this.#cookies].map(([name, value]) => `${name}=${value}`).join("; ");
  }
}

export class RefreshingOAuthProvider implements WorkBuddyCredentialProvider {
  readonly #store: WorkBuddyCredentialStore;
  readonly #baseUrl: string;
  readonly #site: WorkBuddyOAuthSite;
  readonly #loginCommand: string;
  readonly #fetch: typeof fetch;
  #refreshing: Promise<WorkBuddyCredential> | undefined;
  #cached: WorkBuddyCredential | undefined;
  #cachedVersion: string | undefined;
  #loading: Promise<WorkBuddyCredential | undefined> | undefined;

  constructor(options: {
    store: WorkBuddyCredentialStore;
    site?: WorkBuddyOAuthSite;
    loginCommand?: string;
    baseUrl?: string;
    fetch?: typeof fetch;
  }) {
    this.#store = options.store;
    this.#site = options.site ?? WORKBUDDY_CHINA_OAUTH_SITE;
    this.#loginCommand = options.loginCommand ?? `bpr auth login ${this.#site.id === "workbuddy-intl" ? "intl" : "cn"}`;
    this.#baseUrl = (options.baseUrl ?? this.#site.baseUrl).replace(/\/+$/, "");
    this.#fetch = options.fetch ?? fetch;
  }

  async getCredential(_signal: AbortSignal, onRefreshWait?: (durationMs: number) => void): Promise<WorkBuddyCredential> {
    const credential = await this.#loadValidCredential();
    if (!credential) {
      throw new RelayError({
        code: "UPSTREAM_AUTH_FAILED",
        message: `WorkBuddy OAuth credential is not configured${this.#store.location ? ` (${this.#store.location})` : ""}; run ${this.#loginCommand}`,
        status: 401,
      });
    }
    if (credential.expiresAt - nowSeconds() > REFRESH_SKEW_SECONDS) {
      this.#cached = credential;
      return credential;
    }
    const started = performance.now();
    try { return await this.#refreshShared(credential); }
    finally { onRefreshWait?.(performance.now() - started); }
  }

  async refreshRejected(
    rejected: WorkBuddyCredential,
    _signal: AbortSignal,
    onRefreshWait?: (durationMs: number) => void,
  ): Promise<WorkBuddyCredential> {
    const cached = await this.#loadValidCredential();
    if (cached && cached.accessToken !== rejected.accessToken && cached.expiresAt - nowSeconds() > REFRESH_SKEW_SECONDS) {
      return cached;
    }
    const started = performance.now();
    try { return await this.#refreshShared(rejected); }
    finally { onRefreshWait?.(performance.now() - started); }
  }

  #loadCredential(): Promise<WorkBuddyCredential | undefined> {
    this.#loading ??= this.#readCredential().finally(() => { this.#loading = undefined; });
    return this.#loading;
  }

  async #loadValidCredential(skipMissing = false): Promise<WorkBuddyCredential | undefined> {
    if (this.#cached) {
      if (!this.#store.version) return this.#cached;
      const version = await this.#store.version();
      if (version !== undefined && version === this.#cachedVersion) return this.#cached;
      if (version === undefined && this.#cachedVersion === undefined) return this.#cached;
    }
    if (skipMissing && this.#store.version && this.#store.versionTracksMissing !== false) {
      if (await this.#store.version() === undefined) return undefined;
    }
    return this.#loadCredential();
  }

  async #readCredential(): Promise<WorkBuddyCredential | undefined> {
    const version = await this.#store.version?.();
    const credential = await this.#store.load();
    this.#cached = credential;
    this.#cachedVersion = version;
    return credential;
  }

  async refreshNow(_signal: AbortSignal): Promise<WorkBuddyCredential> {
    const credential = await this.#store.load();
    if (!credential) {
      throw new RelayError({
        code: "UPSTREAM_AUTH_FAILED",
        message: `WorkBuddy OAuth credential is not configured${this.#store.location ? ` (${this.#store.location})` : ""}; run ${this.#loginCommand}`,
        status: 401,
      });
    }
    return this.#refreshShared(credential);
  }

  async refreshIfNeeded(windowSeconds = 30 * 60): Promise<"skipped" | "refreshed" | "missing" | "unrefreshable"> {
    const credential = await this.#loadValidCredential(true);
    if (!credential) return "missing";
    if (!credential.refreshToken) return "unrefreshable";
    if (credential.expiresAt - nowSeconds() > windowSeconds) return "skipped";
    await this.#refreshShared(credential);
    return "refreshed";
  }

  async inspect(nowSec = nowSeconds()): Promise<{
    state: "authorized" | "expiring" | "expired" | "missing" | "error";
    remainingSeconds?: number;
    hasRefreshToken: boolean;
  }> {
    try {
      const credential = await this.#loadValidCredential(true);
      if (!credential) return { state: "missing", hasRefreshToken: false };
      const remainingSeconds = credential.expiresAt - nowSec;
      const state = remainingSeconds < 0 ? "expired" : remainingSeconds <= REFRESH_SKEW_SECONDS ? "expiring" : "authorized";
      return { state, remainingSeconds, hasRefreshToken: Boolean(credential.refreshToken) };
    } catch {
      return { state: "error", hasRefreshToken: false };
    }
  }

  #refreshShared(credential: WorkBuddyCredential): Promise<WorkBuddyCredential> {
    const operation = async (lockSignal?: AbortSignal) => {
      const current = await this.#readCredential();
      lockSignal?.throwIfAborted();
      if (!current) {
        throw new RelayError({
          code: "UPSTREAM_AUTH_FAILED",
          message: `WorkBuddy OAuth credential is not configured${this.#store.location ? ` (${this.#store.location})` : ""}; run ${this.#loginCommand}`,
          status: 401,
        });
      }
      if (current.expiresAt - nowSeconds() > REFRESH_SKEW_SECONDS &&
        (current.accessToken !== credential.accessToken || current.refreshToken !== credential.refreshToken || current.expiresAt !== credential.expiresAt)) {
        return current;
      }
      return this.#refresh(current, lockSignal);
    };
    this.#refreshing ??= (this.#store.withRefreshLock ? this.#store.withRefreshLock(operation) : operation()).finally(() => {
      this.#refreshing = undefined;
    });
    return this.#refreshing;
  }

  async #refresh(credential: WorkBuddyCredential, lockSignal?: AbortSignal): Promise<WorkBuddyCredential> {
    const timeout = AbortSignal.timeout(REFRESH_TIMEOUT_MS);
    const signal = lockSignal ? AbortSignal.any([timeout, lockSignal]) : timeout;
    signal.throwIfAborted();
    if (!credential.refreshToken) {
      throw new RelayError({
        code: "UPSTREAM_AUTH_FAILED",
        message: `WorkBuddy OAuth credential cannot be refreshed; run ${this.#loginCommand}`,
        status: 401,
      });
    }
    const headers: Record<string, string> = {
      ...oauthCompatibilityHeaders(this.#site),
      "x-refresh-token": credential.refreshToken,
      "x-auth-refresh-source": "workbuddy",
    };
    if (credential.enterpriseId) headers["x-enterprise-id"] = credential.enterpriseId;

    let response: Response;
    try {
      response = await this.#fetch(`${this.#baseUrl}${REFRESH_PATH}`, { method: "POST", headers, signal });
    } catch (error) {
      throw upstreamUnavailable("WorkBuddy token refresh failed", error);
    }
    if (!response.ok) throw httpAuthError(response.status);

    let envelope: ApiEnvelope;
    try {
      envelope = (await response.json()) as ApiEnvelope;
    } catch (error) {
      throw protocolError("WorkBuddy token refresh returned invalid JSON", error);
    }
    const data = asRecord(envelope.data) as OAuthTokenData;
    if (envelope.code !== 0 || !data.accessToken) {
      throw new RelayError({
        code: "UPSTREAM_AUTH_FAILED",
        message: `WorkBuddy OAuth credential refresh was rejected; run ${this.#loginCommand}`,
        status: 401,
      });
    }
    const refreshed = compactCredential({
      ...credential,
      accessToken: data.accessToken,
      refreshToken: data.refreshToken || credential.refreshToken,
      ...(data.domain || credential.domain ? { domain: data.domain || credential.domain } : {}),
      expiresAt: nowSeconds() + positiveNumber(data.expiresIn, 3600),
    });
    signal.throwIfAborted();
    await this.#store.save(refreshed);
    this.#cached = undefined;
    this.#cachedVersion = undefined;
    return refreshed;
  }
}

export function oauthCompatibilityHeaders(site: WorkBuddyOAuthSite = WORKBUDDY_CHINA_OAUTH_SITE): Record<string, string> {
  return {
    accept: "application/json, text/plain, */*",
    "content-type": "application/json",
    origin: site.origin,
    referer: `${site.origin}/`,
    "user-agent": "BitpirateRelay/0.1",
    "x-requested-with": "XMLHttpRequest",
  };
}

export function oauthChatHeaders(
  credential: WorkBuddyCredential,
  site: WorkBuddyOAuthSite = WORKBUDDY_CHINA_OAUTH_SITE,
): Record<string, string> {
  const headers: Record<string, string> = {
    ...oauthCompatibilityHeaders(site),
    accept: "text/event-stream",
    authorization: `Bearer ${credential.accessToken}`,
    "x-product": "SaaS",
  };
  if (credential.uid) headers["x-user-id"] = credential.uid;
  else headers["x-no-user-id"] = "1";
  if (credential.enterpriseId) headers["x-enterprise-id"] = credential.enterpriseId;
  else headers["x-no-enterprise-id"] = "1";
  if (credential.refreshToken) headers["x-refresh-token"] = credential.refreshToken;
  if (credential.domain) headers["x-domain"] = credential.domain;
  else headers["x-no-department-info"] = "1";
  return headers;
}

function compactCredential(credential: WorkBuddyCredential): WorkBuddyCredential {
  return Object.fromEntries(
    Object.entries(credential).filter((entry): entry is [string, string | number] => entry[1] !== undefined),
  ) as unknown as WorkBuddyCredential;
}

function isHttpsUrl(value: string): boolean {
  try {
    return new URL(value).protocol === "https:";
  } catch {
    return false;
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function positiveNumber(value: unknown, fallback: number): number {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : fallback;
}

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

function httpAuthError(status: number): RelayError {
  return new RelayError({
    code: "UPSTREAM_AUTH_FAILED",
    message: `WorkBuddy OAuth request failed with HTTP ${status}`,
    status: status === 401 || status === 403 ? status : 502,
    retryable: status >= 500,
  });
}

function upstreamUnavailable(message: string, cause: unknown): RelayError {
  return new RelayError({ code: "UPSTREAM_UNAVAILABLE", message, status: 502, retryable: true, cause });
}

function protocolError(message: string, cause?: unknown): RelayError {
  return new RelayError({ code: "PROTOCOL_INCOMPATIBLE", message, status: 502, cause });
}

class PendingOAuthError extends Error {}
