import { deepStrictEqual } from 'node:assert/strict'
import { Arbitrary, Effect, Schema } from 'effect'
import fc from 'fast-check'

export function schemaArbitrary<S extends Schema.Constraint>(schema: S, options?: { readonly size?: number }) {
  const arbitrary = Arbitrary.schema(schema)
  // Effect owns schema generation; shrinking its seed would generate unrelated values.
  return fc.noShrink(fc.integer()).map((seed) =>
    Effect.runSync(Arbitrary.sampleEffect(arbitrary, { seed, count: 1, size: options?.size }))[0]!,
  )
}

export function assertProperty<T>(property: fc.IProperty<T>, options?: fc.Parameters<T>): void
export function assertProperty<T>(property: fc.IAsyncProperty<T>, options?: fc.Parameters<T>): Promise<void>
export function assertProperty<T>(
  property: fc.IProperty<T> | fc.IAsyncProperty<T>,
  options?: fc.Parameters<T>,
): void | Promise<void> {
  // fast-check reports the effective seed, shrink path and counterexample.
  return fc.assert(property, options)
}

export function assertSchemaRoundTrip<S extends Schema.ConstraintCodec<unknown, unknown>>(
  schema: S,
  options?: fc.Parameters<[S['Type']]>,
) {
  const encode = Schema.encodeSync(schema)
  const decode = Schema.decodeUnknownSync(schema)
  assertProperty(fc.property(schemaArbitrary(schema), (value) => deepStrictEqual(decode(encode(value)), value)), options)
}
