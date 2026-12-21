import { InferenceError } from './domain.js'

export function inferenceError(cause?: unknown) {
  const detail = cause instanceof InferenceError
    ? cause.message
    : cause instanceof Error
      ? cause.message
      : ''
  if (detail) console.error('[PiInference]', detail)
  return new InferenceError({
    message: detail || 'Inference failed. Check the configured Pi model and credentials.',
  })
}

export const USER_ABORTED_MESSAGE = 'INFERENCE_ABORTED_BY_USER'
