import type { ApiErrorBody, ApiErrorCode } from "@forefi/shared-types";

const STATUS: Record<ApiErrorCode, number> = {
  insufficient_balance: 402,
  price_moved: 409,
  region_blocked: 403,
  market_closed: 409,
  limit_exceeded: 409,
  quote_expired: 410,
  not_found: 404,
  unauthorized: 401,
  invalid: 400,
  unavailable: 503,
};

/** Thrown anywhere; the HTTP layer turns it into `ApiErrorBody`. */
export class ApiError extends Error {
  readonly body: ApiErrorBody;
  readonly status: number;
  constructor(code: ApiErrorCode, message: string, extra: Omit<ApiErrorBody, "code" | "message"> = {}, status?: number) {
    super(message);
    this.name = "ApiError";
    this.body = { code, message, ...extra };
    this.status = status ?? STATUS[code];
  }
}

export function invalid(message: string): ApiError {
  return new ApiError("invalid", message);
}
export function notFound(what: string): ApiError {
  return new ApiError("not_found", `${what} not found`);
}
