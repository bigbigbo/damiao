import { InferenceError } from './domain.js'

export function inferenceError(cause?: unknown) {
  if (cause instanceof InferenceError) return cause
  return new InferenceError({
    message: (cause instanceof Error && cause.message) || 'Inference failed. Check the configured Pi model and credentials.',
  })
}

export const USER_ABORTED_MESSAGE = 'INFERENCE_ABORTED_BY_USER'
