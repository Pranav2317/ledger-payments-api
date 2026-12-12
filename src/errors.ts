export type ErrorType =
  | 'invalid_request_error'
  | 'idempotency_error'
  | 'invalid_state_error'
  | 'not_found_error'
  | 'api_error';

/** Every error the API returns is one of these, rendered as `{ error: {...} }`. */
export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly type: ErrorType,
    readonly code: string,
    message: string,
    readonly param?: string,
  ) {
    super(message);
    this.name = 'ApiError';
  }

  toJSON(requestId: string): ErrorBody {
    return {
      error: {
        type: this.type,
        code: this.code,
        message: this.message,
        ...(this.param ? { param: this.param } : {}),
        request_id: requestId,
      },
    };
  }
}

export interface ErrorBody {
  error: { type: ErrorType; code: string; message: string; param?: string; request_id: string };
}

export const invalidRequest = (code: string, message: string, param?: string) =>
  new ApiError(400, 'invalid_request_error', code, message, param);

export const notFound = (what: string, id: string) =>
  new ApiError(404, 'not_found_error', 'resource_missing', `No such ${what}: '${id}'`, 'id');
