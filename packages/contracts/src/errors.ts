import { Schema } from 'effect'

export class ValidationError extends Schema.TaggedError<ValidationError>()(
  'ValidationError', { message: Schema.String },
) {}
export class NotFoundError extends Schema.TaggedError<NotFoundError>()(
  'NotFoundError', { message: Schema.String },
) {}
export class ConflictError extends Schema.TaggedError<ConflictError>()(
  'ConflictError', { message: Schema.String },
) {}
export class AgentHomeUnavailable extends Schema.TaggedError<AgentHomeUnavailable>()(
  'AgentHomeUnavailable', { message: Schema.String },
) {}

export type DomainError = ValidationError | NotFoundError | ConflictError | AgentHomeUnavailable
