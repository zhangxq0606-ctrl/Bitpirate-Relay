export const relayErrorCodes = [
  "LOCAL_AUTH_FAILED",
  "UPSTREAM_AUTH_FAILED",
  "QUOTA_EXHAUSTED",
  "RATE_LIMITED",
  "UPSTREAM_UNAVAILABLE",
  "PROTOCOL_INCOMPATIBLE",
  "MODEL_NOT_FOUND",
  "INVALID_REQUEST",
  "INTERNAL_ERROR",
] as const;

export type RelayErrorCode = (typeof relayErrorCodes)[number];

export class RelayError extends Error {
  readonly code: RelayErrorCode;
  readonly status: number;
  readonly retryable: boolean;
  readonly retryAfterMs: number | undefined;

  constructor(options: {
    code: RelayErrorCode;
    message: string;
    status: number;
    retryable?: boolean;
    retryAfterMs?: number;
    cause?: unknown;
  }) {
    super(options.message, { cause: options.cause });
    this.name = "RelayError";
    this.code = options.code;
    this.status = options.status;
    this.retryable = options.retryable ?? false;
    this.retryAfterMs = Number.isFinite(options.retryAfterMs) && options.retryAfterMs! >= 0 ? options.retryAfterMs : undefined;
  }
}
