/**
 * Every error response has the same shape:
 *   { "error": { "code": "out_of_stock", "message": "…", "fields": { "phone": "…" } } }
 * `message` is safe to show to buyers; the Mini App translates by `code` where it can.
 */
export type ErrorCode =
  | "bad_request"
  | "validation_failed"
  | "unauthorized"
  | "forbidden"
  | "not_found"
  | "conflict"
  | "rate_limited"
  | "shop_closed"
  | "out_of_stock"
  | "price_changed"
  | "delivery_changed"
  | "invite_used"
  | "too_many_open_orders"
  | "too_many_cancels"
  | "plan_limit"
  | "blocked"
  | "banned"
  | "phone_required"
  | "deposit_needed"
  | "invalid_transition"
  | "storage_off"
  | "stock_held"
  | "stock_changed"
  | "feature_off"
  | "internal";

export class ApiError extends Error {
  constructor(
    readonly status: 400 | 401 | 403 | 404 | 409 | 422 | 429 | 500 | 503,
    readonly code: ErrorCode,
    message: string,
    readonly fields?: Record<string, unknown>,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

export function errorBody(code: ErrorCode, message: string, fields?: Record<string, unknown>) {
  return { error: fields ? { code, message, fields } : { code, message } };
}
