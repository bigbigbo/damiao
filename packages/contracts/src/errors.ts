import { Schema } from 'effect'

export class ValidationError extends Schema.TaggedError<ValidationError>()(
  'ValidationError', { message: Schema.String },
) {}
export class NotFoundError extends Schema.TaggedError<NotFoundError>()(
  'NotFoundError', { message: Schema.String },
) {}
export class ConflictError extends Schema.TaggedError<ConflictError>()(
  'ConflictError', {
    message: Schema.String,
    code: Schema.optionalKey(Schema.Literals(['baseline_changed', 'execution_conflict'])),
    decision: Schema.optionalKey(Schema.Json),
  },
) {}
export class AgentHomeUnavailable extends Schema.TaggedError<AgentHomeUnavailable>()(
  'AgentHomeUnavailable', { message: Schema.String },
) {}
export class BrainModelSelectionError extends Schema.TaggedError<BrainModelSelectionError>()(
  'BrainModelSelectionError', { message: Schema.String, code: Schema.Literals(['model_not_found', 'auth_missing']) },
) {}

export type DomainError = ValidationError | NotFoundError | ConflictError | AgentHomeUnavailable
