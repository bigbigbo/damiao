import { Schema } from 'effect'
import { Decision, WorldFactCandidateConflict, WorldFactCandidateUnprocessable } from '@damiao/contracts'

export class UnauthorizedError extends Schema.TaggedError<UnauthorizedError>()(
  'UnauthorizedError',
  { message: Schema.String },
) {}

export class CursorExpiredError extends Schema.TaggedError<CursorExpiredError>()(
  'CursorExpiredError',
  { message: Schema.String },
) {}

export class VersionConflictError extends Schema.TaggedError<VersionConflictError>()(
  'VersionConflictError',
  {
    message: Schema.String, code: Schema.optionalKey(Schema.String),
    decision: Schema.optionalKey(Decision),
  },
) {}

export class HttpError extends Schema.TaggedError<HttpError>()(
  'HttpError',
  { status: Schema.Number, message: Schema.String },
) {}

export class WorldFactCandidateError extends Schema.TaggedError<WorldFactCandidateError>()(
  'WorldFactCandidateError',
  {
    status: Schema.Literals([409, 422]),
    body: Schema.Union([WorldFactCandidateConflict, WorldFactCandidateUnprocessable]),
    message: Schema.String,
  },
) {}

export class NetworkError extends Schema.TaggedError<NetworkError>()(
  'NetworkError',
  { message: Schema.String },
) {}

export class DecodeError extends Schema.TaggedError<DecodeError>()(
  'DecodeError',
  { message: Schema.String },
) {}

export type ApiError =
  | UnauthorizedError
  | CursorExpiredError
  | VersionConflictError
  | HttpError
  | WorldFactCandidateError
  | NetworkError
  | DecodeError

export function isApiError(error: unknown): error is ApiError {
  return (
    error instanceof UnauthorizedError
    || error instanceof CursorExpiredError
    || error instanceof VersionConflictError
    || error instanceof HttpError
    || error instanceof WorldFactCandidateError
    || error instanceof NetworkError
    || error instanceof DecodeError
  )
}

export function formatApiError(error: unknown): string {
  if (error instanceof UnauthorizedError) {
    return '本机访问凭证无效或已失效，请重新填写 Token。'
  }
  if (error instanceof CursorExpiredError) {
    return '事件流游标已过期，正在重新拉取最新快照。'
  }
  if (error instanceof VersionConflictError) {
    if (error.code === 'baseline_changed') return error.message
    return `数据版本已更新，请核对最新状态后重试（${error.message}）。`
  }
  if (error instanceof HttpError) {
    if (error.status === 422) return error.message
    return `服务请求失败（HTTP ${error.status}）：${error.message}`
  }
  if (error instanceof NetworkError) {
    return `无法连接到本机 Daemon：${error.message}`
  }
  if (error instanceof DecodeError) {
    return `服务端响应格式校验失败：${error.message}`
  }
  if (error instanceof Error) {
    return error.message
  }
  return '发生未知错误，请稍后重试。'
}
