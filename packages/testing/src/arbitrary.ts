import { deepStrictEqual } from 'node:assert/strict'
import { Arbitrary, Effect, Schema } from 'effect'
import fc from 'fast-check'

const maxShrinksPerStep = 128

export function schemaArbitrary<S extends Schema.Constraint>(schema: S, options?: { readonly size?: number }): fc.Arbitrary<S['Type']> {
  const arbitrary = Arbitrary.schema(schema)
  type Value = S['Type']
  type ShrinkContext = { seed: number; path: readonly number[] }
  const check = (seed: number, maxShrinks: number, property: (value: Value) => boolean) =>
    Effect.runSync(Arbitrary.checkEffect(arbitrary, property, {
      seed, runs: 1, concurrency: 1, size: options?.size, maxShrinks,
    }))

  return new class extends fc.Arbitrary<Value> {
    generate(random: fc.Random) {
      const seed = random.nextInt()
      const result = check(seed, 0, () => false)
      if (result._tag !== 'Falsified') throw new Error(Arbitrary.formatCheckFailure(result) ?? 'No schema sample generated')
      return new fc.Value(result.initialInput, { seed, path: [] } satisfies ShrinkContext)
    }

    canShrinkWithoutContext(_value: unknown): _value is Value { return false }

    shrink(_value: Value, context: unknown) {
      if (context === undefined) return fc.Stream.nil<fc.Value<Value>>()
      const { seed, path } = context as ShrinkContext
      const route = [0, ...path]
      const children: fc.Value<Value>[] = []
      let depth = 0
      let sibling = 0
      // Effect counts filtered-out candidates too. Grow the budget with the path
      // so previously exposed children remain reachable on replay.
      check(seed, route.length * maxShrinksPerStep, (value) => {
        if (depth === route.length) {
          children.push(new fc.Value(value, { seed, path: [...path, children.length] } satisfies ShrinkContext))
          return true
        }
        if (sibling++ !== route[depth]) return true
        depth++
        sibling = 0
        return false
      })
      return fc.stream(children.values())
    }
  }()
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
