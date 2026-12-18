import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { buildServer, makeBearerResolver } from '../mcp.ts';
import { bearer } from './credentials.ts';
import { rejectOtherMethods, type HttpPlugin } from './route.ts';

export const mcpRoutes: HttpPlugin = async (app) => {
  // --- MCP (Streamable HTTP) -------------------------------------------
  rejectOtherMethods(app, '/mcp', 'POST', 'method not allowed; POST only on a stateless MCP endpoint');
  // Only the SDK owns a raw stream. Keep this parser scoped to this plugin.
  app.removeAllContentTypeParsers();
  app.addContentTypeParser('*', (_req, stream, done) => done(null, stream));
  app.post('/mcp', async (req, reply) => {
    const token = bearer(req);
    const generation = req.headers['x-hrt-restore-generation'];
    const server = buildServer(makeBearerResolver(() => token, () => typeof generation === 'string' ? generation : undefined));
    // Answer with a single JSON response rather than opening an SSE stream.
    //
    // Every tool here is one request, one answer -- initialize, tools/list,
    // tools/call -- so a stream buys the client nothing and costs compatibility
    // twice over. The spec lets a client send only `Accept: application/json`,
    // and this endpoint answered 406 for that; and between the client and here
    // sit proxies that treat `text/event-stream` as something to buffer, which
    // turns a 1.7 s reply into a timeout. A plain JSON body has neither problem,
    // and it is the shape every other call this server answers already has.
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });

    // Accept either Accept header, then answer JSON either way.
    //
    // The SDK validates the header before the response mode is chosen, so a
    // client that sends only `application/json` -- which the spec permits -- was
    // still refused with 406 even though nothing about this server needs a
    // stream. Widening it here rather than upstream keeps the refusal for a
    // header that accepts neither, and changes nothing for a client that already
    // sends both.
    const accept = String(req.headers.accept || '');
    const namesJson = accept.includes('application/json');
    const namesSse = accept.includes('text/event-stream');
    if (namesJson !== namesSse) {
      req.headers.accept = 'application/json, text/event-stream';
    }
    reply.raw.on('close', () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    // Fastify cannot run its response hooks after the SDK takes ownership.
    for (const [name, value] of Object.entries(reply.getHeaders())) {
      if (value !== undefined) reply.raw.setHeader(name, value);
    }
    reply.hijack();
    try {
      await transport.handleRequest(req.raw, reply.raw);
    } catch {
      reply.raw.destroy();
    }
  });
};
