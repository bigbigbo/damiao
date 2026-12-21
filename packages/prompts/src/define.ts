import { Schema } from 'effect'

export const noPromptInput = Schema.Record(Schema.String, Schema.Never)

export function definePrompt<S extends Schema.ConstraintDecoder<unknown>, const Id extends string, const Domain extends string>({
  id, domain, description, inputSchema, render,
}: {
  id: Id
  domain: Domain
  description: string
  inputSchema: S
  render: (input: NoInfer<S['Type']>) => string
}) {
  const decode = Schema.decodeUnknownSync(inputSchema, { onExcessProperty: 'error' })
  return {
    id, domain, description, inputSchema,
    render: (input: S['Encoded']) => render(decode(input)),
  }
}
