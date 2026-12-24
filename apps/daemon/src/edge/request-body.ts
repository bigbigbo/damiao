import { ValidationError } from '@damiao/contracts'
import { Effect, Schema } from 'effect'
import type { Context } from 'hono'

export function jsonBody<Value>(context: Context, schema: Schema.Decoder<Value>, strict = false) {
  return Effect.tryPromise({
    try: () => context.req.json<unknown>(),
    catch: () => new ValidationError({ message: 'Expected a JSON object' }),
  }).pipe(Effect.flatMap(Schema.decodeUnknownEffect(schema, strict ? { onExcessProperty: 'error' } : undefined)))
}

export function optionalJsonBody<Value>(context: Context, schema: Schema.Decoder<Value>, strict = false) {
  return Effect.promise(() => context.req.text()).pipe(
    Effect.flatMap((text) => Effect.try({
      try: () => (text.trim().length > 0 ? JSON.parse(text) : {}) as unknown,
      catch: () => new ValidationError({ message: 'Expected a JSON object' }),
    })),
    Effect.flatMap(Schema.decodeUnknownEffect(schema, strict ? { onExcessProperty: 'error' } : undefined)),
  )
}
