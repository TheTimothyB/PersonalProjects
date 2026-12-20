import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import type { OAuthResourceContext } from '@cloudflare/workers-oauth-provider';
import { SCOPE, isOwner, type Env, type Props } from './env';
import { modules } from './modules/index';
import { ToolError, type HubModule, type Tool, type ToolContext } from './modules/types';

function register(server: McpServer, mod: HubModule, tool: Tool, ctx: ToolContext): void {
  const name = `${mod.name}_${tool.name}`;
  server.registerTool(
    name,
    {
      description: tool.description,
      inputSchema: tool.input,
      annotations: { readOnlyHint: tool.readOnly, destructiveHint: !tool.readOnly },
    },
    async (args: Record<string, unknown>) => {
      const started = Date.now();
      let ok = false;
      try {
        const text = await tool.run(args, ctx);
        ok = true;
        return { content: [{ type: 'text' as const, text }] };
      } catch (e) {
        if (e instanceof ToolError) return { content: [{ type: 'text' as const, text: e.message }], isError: true };
        console.error({ event: 'tool_error', tool: name, error: e instanceof Error ? e.message : String(e) });
        return { content: [{ type: 'text' as const, text: `${name} failed. See the hub's logs.` }], isError: true };
      } finally {
        // Names and timing only. Arguments and results can hold private data, so they are never logged.
        console.log({ event: 'tool_call', tool: name, ok, ms: Date.now() - started });
      }
    },
  );
}

/** Serves /mcp. The OAuth library has already checked the token by the time this runs. */
export const mcp = {
  async fetch(req: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    const { props, auth } = ctx as OAuthResourceContext<Props>;
    // Checked on every call, so changing OWNER_EMAIL cuts off existing connections at once.
    if (!isOwner(env, props?.email) || !auth.scope.includes(SCOPE)) return new Response('Forbidden', { status: 403 });
    // Stateless: nothing to stream outside a request, and no session to end.
    if (req.method !== 'POST') return new Response('Method not allowed', { status: 405, headers: { allow: 'POST' } });

    const server = new McpServer({ name: 'gateway', version: '0.1.0' });
    const context: ToolContext = { env, origin: new URL(req.url).origin };
    for (const mod of modules) for (const tool of mod.tools) register(server, mod, tool, context);
    const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
    await server.connect(transport);
    return transport.handleRequest(req);
  },
};
