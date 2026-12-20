import { OAuthProvider } from '@cloudflare/workers-oauth-provider';
import { LOOPBACK, isAllowedRedirect, pages } from './auth';
import { SCOPE, type Env } from './env';
import { mcp } from './mcp';

const DAY = 24 * 60 * 60;

const providers = new Map<string, OAuthProvider<Env>>();

/** The OAuth library needs the hub's own address, which is whatever address Cloudflare served it on. */
function providerFor(origin: string): OAuthProvider<Env> {
  let provider = providers.get(origin);
  if (!provider) {
    provider = new OAuthProvider<Env>({
      apiRoute: '/mcp',
      apiHandler: mcp,
      defaultHandler: pages,
      authorizeEndpoint: '/authorize',
      tokenEndpoint: '/oauth/token',
      clientRegistrationEndpoint: '/oauth/register',
      clientIdMetadataDocumentEnabled: true,
      scopesSupported: [SCOPE, 'offline_access'],
      requiredScopes: [SCOPE],
      resourceMetadata: { resource: `${origin}/mcp`, authorization_servers: [origin], resource_name: 'Gateway' },
      // Stay connected while in use; sign in again after 90 idle days.
      refreshTokenTTL: 90 * DAY,
      refreshTokenIdleTTL: 90 * DAY,
      clientRegistrationCallback({ clientMetadata }) {
        const uris = clientMetadata.redirect_uris;
        if (!Array.isArray(uris) || !uris.length || !uris.every(isAllowedRedirect)) {
          return { code: 'invalid_redirect_uri', description: 'Only Claude can connect to this hub.' };
        }
      },
    });
    providers.set(origin, provider);
  }
  return provider;
}

export default {
  fetch(req, env, ctx) {
    const url = new URL(req.url);
    if (url.protocol === 'http:' && !LOOPBACK.includes(url.hostname)) {
      url.protocol = 'https:';
      return Response.redirect(url.toString(), 301);
    }
    return providerFor(url.origin).fetch(req, env, ctx);
  },
} satisfies ExportedHandler<Env>;
