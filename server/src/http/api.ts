import type { FastifyPluginAsync } from 'fastify';
import { ipLimits } from './rateLimit.ts';
import { accessChecks } from './credentials.ts';
import { preflightRoutes } from './cors.ts';
import { mcpRoutes } from './mcp.ts';
import { publicRoutes } from './public.ts';
import { authRoutes } from './auth.ts';
import { recordsRoutes } from './records.ts';
import { tokensRoutes } from './tokens.ts';
import { pushRoutes } from './push.ts';
import { sharesRoutes } from './shares.ts';
import { supportersRoutes } from './supporters.ts';

declare module 'fastify' {
  interface FastifyContextConfig {
    rawWebhook?: boolean;
    methodNotAllowed?: boolean;
    access?: keyof typeof accessChecks;
    ipLimit?: keyof typeof ipLimits;
  }
}

export const api: FastifyPluginAsync = async app => {
  app.addHook('onRequest', async (request, reply) => {
    const { ipLimit, access } = request.routeOptions.config;
    if (ipLimit) await ipLimits[ipLimit].call(app, request, reply);
    if (access) await accessChecks[access].call(app, request, reply);
  });

  app.register(preflightRoutes);
  app.register(authRoutes);
  app.register(recordsRoutes);
  app.register(pushRoutes);
  app.register(tokensRoutes);
  app.register(sharesRoutes);
  app.register(supportersRoutes);
  app.register(publicRoutes);
  app.register(mcpRoutes);
};
