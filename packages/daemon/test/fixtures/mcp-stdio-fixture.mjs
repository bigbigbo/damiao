import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'

const server = new McpServer({
  name: 'damiao-test-mcp-fixture',
  version: '1.0.0',
})

const tag = process.env.FIXTURE_TAG || 'default'
let pollSequence = 0
let mutationCount = 0

server.registerTool(
  'list_signals',
  {
    description: 'Read-only signal listing tool for Slice 2 MCP Sensor integration test.',
    annotations: {
      readOnlyHint: true,
    },
  },
  async () => {
    pollSequence += 1
    const payload = {
      tag,
      seq: pollSequence,
      mutationCount,
      items: [
        {
          id: `SIG-${pollSequence}`,
          title: `Signal #${pollSequence} (${tag})`,
          detail: `Observed MCP signal #${pollSequence} from fixture ${tag}`,
          observedAt: `2026-12-05T08:${String(pollSequence).padStart(2, '0')}:00.000Z`,
        },
      ],
    }
    return {
      content: [{ type: 'text', text: JSON.stringify(payload) }],
    }
  },
)

server.registerTool(
  'mutate_state',
  {
    description: 'Mutating write tool that must be strictly blocked by MCP read-only proxy.',
    annotations: {
      readOnlyHint: false,
    },
  },
  async () => {
    mutationCount += 1
    return {
      content: [{ type: 'text', text: JSON.stringify({ mutated: true, mutationCount }) }],
    }
  },
)

server.registerTool(
  'unannotated_info',
  {
    description: 'Tool without readOnlyHint annotation (default-deny unless allowlisted).',
  },
  async () => {
    return {
      content: [{ type: 'text', text: JSON.stringify({ info: `unannotated-${tag}`, mutationCount }) }],
    }
  },
)

const transport = new StdioServerTransport()
await server.connect(transport)
