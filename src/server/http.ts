import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { LOCKED_MODEL_ID } from '../config/index.js';
import { createWonderVerseMcpServer } from '../mcp/server.js';
import type { WonderVerseRuntime } from '../runtime.js';
import {
  isAllowedOrigin,
  verifyBearerAuthHeader,
  verifySignedAudioToken,
} from '../security/auth.js';
import { McpOAuthProvider, renderAuthorizeHtml } from '../security/oauth.js';
import { SafeAudioFilenameSchema } from '../validation/schemas.js';

const MAX_BODY_BYTES = 64 * 1024; // 64 KB

export function createHttpMcpServer(runtime: WonderVerseRuntime): http.Server {
  const oauth = new McpOAuthProvider(runtime.config.mcpAuthToken);

  const server = http.createServer(async (req, res) => {
    try {
      await handleHttpRequest(runtime, oauth, req, res);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Internal server error';
      runtime.logger.error('Unhandled HTTP server error', { error: msg });
      if (!res.headersSent) {
        sendJson(res, 500, { error: 'Internal server error' });
      }
    }
  });

  return server;
}

function resolvePublicBaseUrl(runtime: WonderVerseRuntime, req: IncomingMessage): string {
  if (runtime.config.publicBaseUrl) {
    return runtime.config.publicBaseUrl;
  }
  const protoHeader = req.headers['x-forwarded-proto'];
  const proto =
    typeof protoHeader === 'string' && (protoHeader === 'https' || protoHeader === 'http')
      ? protoHeader
      : 'http';
  const host = req.headers.host ?? `${runtime.config.host}:${runtime.config.port}`;
  return `${proto}://${host}`;
}

async function handleHttpRequest(
  runtime: WonderVerseRuntime,
  oauth: McpOAuthProvider,
  req: IncomingMessage,
  res: ServerResponse,
): Promise<void> {
  const baseUrl = resolvePublicBaseUrl(runtime, req);
  const url = new URL(req.url ?? '/', baseUrl);

  // Origin check to mitigate DNS rebinding (allows Claude.ai, configured origins, loopback, and same-origin OAuth)
  if (!isAllowedOrigin(req, runtime.config.allowedOrigins, baseUrl)) {
    sendJson(res, 403, { error: 'Origin not allowed' });
    return;
  }

  // Strict CORS headers for validated origins only (never '*')
  const requestOrigin = req.headers.origin;
  if (requestOrigin) {
    res.setHeader('Access-Control-Allow-Origin', requestOrigin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
    res.setHeader(
      'Access-Control-Allow-Headers',
      'Authorization, Content-Type, Accept, Mcp-Session-Id, MCP-Protocol-Version',
    );
    res.setHeader('Access-Control-Expose-Headers', 'Mcp-Session-Id');
  }

  if (req.method === 'OPTIONS') {
    res.writeHead(204, { 'Cache-Control': 'no-store' });
    res.end();
    return;
  }

  // Unauthenticated health endpoint (no secrets exposed)
  if (req.method === 'GET' && url.pathname === '/health') {
    sendJson(res, 200, {
      status: 'ok',
      service: 'wonderverse-ai-voice-connector',
      model: LOCKED_MODEL_ID,
    });
    return;
  }

  // OAuth 2.1 Protected Resource Metadata (RFC 9728)
  if (req.method === 'GET' && url.pathname === '/.well-known/oauth-protected-resource') {
    sendJson(res, 200, {
      resource: `${baseUrl}/mcp`,
      authorization_servers: [baseUrl],
      bearer_methods_supported: ['header'],
      scopes_supported: ['voice:generate', 'voice:read'],
    });
    return;
  }

  // OAuth 2.1 Authorization Server Metadata (RFC 8414)
  if (req.method === 'GET' && url.pathname === '/.well-known/oauth-authorization-server') {
    sendJson(res, 200, {
      issuer: baseUrl,
      authorization_endpoint: `${baseUrl}/authorize`,
      token_endpoint: `${baseUrl}/token`,
      registration_endpoint: `${baseUrl}/register`,
      response_types_supported: ['code'],
      grant_types_supported: ['authorization_code'],
      code_challenge_methods_supported: ['S256'],
      token_endpoint_auth_methods_supported: ['none', 'client_secret_post'],
    });
    return;
  }

  // OAuth 2.1 Dynamic Client Registration (RFC 7591)
  if (req.method === 'POST' && url.pathname === '/register') {
    try {
      const body = (await readJsonBody(req, MAX_BODY_BYTES)) as { redirect_uris?: unknown };
      const registered = oauth.registerClient(body.redirect_uris);
      sendJson(res, 201, registered);
    } catch (err) {
      sendJson(res, 400, {
        error: 'invalid_client_metadata',
        error_description: err instanceof Error ? err.message : 'Invalid registration request.',
      });
    }
    return;
  }

  // OAuth 2.1 Authorization Endpoint (GET consent form)
  if (req.method === 'GET' && url.pathname === '/authorize') {
    const clientId = url.searchParams.get('client_id') ?? '';
    const redirectUri = url.searchParams.get('redirect_uri') ?? '';
    const state = url.searchParams.get('state') ?? '';
    const codeChallenge = url.searchParams.get('code_challenge') ?? '';
    const codeChallengeMethod = url.searchParams.get('code_challenge_method') ?? 'S256';

    if (!oauth.isValidClientRequest(clientId, redirectUri)) {
      sendJson(res, 400, { error: 'invalid_request', error_description: 'Invalid client_id or redirect_uri.' });
      return;
    }

    const html = renderAuthorizeHtml({
      clientId,
      redirectUri,
      state,
      codeChallenge,
      codeChallengeMethod,
    });
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(html);
    return;
  }

  // OAuth 2.1 Authorization Endpoint (POST passphrase consent)
  if (req.method === 'POST' && url.pathname === '/authorize') {
    const form = await readFormBody(req, MAX_BODY_BYTES);
    const clientId = form.get('client_id') ?? '';
    const redirectUri = form.get('redirect_uri') ?? '';
    const state = form.get('state') ?? '';
    const codeChallenge = form.get('code_challenge') ?? '';
    const codeChallengeMethod = form.get('code_challenge_method') ?? 'S256';
    const passphrase = form.get('passphrase') ?? '';

    try {
      const code = oauth.issueAuthorizationCode({
        passphrase,
        clientId,
        redirectUri,
        codeChallenge,
        codeChallengeMethod,
      });

      if (!code) {
        const html = renderAuthorizeHtml({
          clientId,
          redirectUri,
          state,
          codeChallenge,
          codeChallengeMethod,
          errorMessage: 'Invalid MCP_AUTH_TOKEN passphrase.',
        });
        res.writeHead(401, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(html);
        return;
      }

      const target = new URL(redirectUri);
      target.searchParams.set('code', code);
      if (state) target.searchParams.set('state', state);
      res.writeHead(302, { Location: target.toString(), 'Cache-Control': 'no-store' });
      res.end();
    } catch (err) {
      sendJson(res, 400, {
        error: 'invalid_request',
        error_description: err instanceof Error ? err.message : 'Authorization failed.',
      });
    }
    return;
  }

  // OAuth 2.1 Token Endpoint
  if (req.method === 'POST' && url.pathname === '/token') {
    const contentType = req.headers['content-type'] ?? '';
    let code = '';
    let clientId = '';
    let redirectUri = '';
    let codeVerifier = '';

    if (contentType.includes('application/json')) {
      const body = (await readJsonBody(req, MAX_BODY_BYTES)) as Record<string, string>;
      code = body.code ?? '';
      clientId = body.client_id ?? '';
      redirectUri = body.redirect_uri ?? '';
      codeVerifier = body.code_verifier ?? '';
    } else {
      const form = await readFormBody(req, MAX_BODY_BYTES);
      code = form.get('code') ?? '';
      clientId = form.get('client_id') ?? '';
      redirectUri = form.get('redirect_uri') ?? '';
      codeVerifier = form.get('code_verifier') ?? '';
    }

    const tokenResponse = oauth.exchangeCodeForToken({
      code,
      clientId,
      redirectUri,
      codeVerifier,
    });
    if (!tokenResponse) {
      sendJson(res, 400, { error: 'invalid_grant', error_description: 'Invalid or expired authorization code.' });
      return;
    }
    sendJson(res, 200, tokenResponse);
    return;
  }

  // Authenticated, short-lived MP3 audio download/playback endpoint
  if (req.method === 'GET' && url.pathname.startsWith('/audio/')) {
    const rawName = decodeURIComponent(url.pathname.slice('/audio/'.length));
    const parsedName = SafeAudioFilenameSchema.safeParse(rawName);
    if (!parsedName.success) {
      sendJson(res, 400, { error: 'Invalid audio filename.' });
      return;
    }
    const token = url.searchParams.get('token') ?? undefined;
    const check = verifySignedAudioToken(parsedName.data, token, runtime.config.mcpAuthToken);
    if (!check.valid) {
      sendJson(res, 401, { error: 'Unauthorized', message: check.reason ?? 'Invalid or expired link.' });
      return;
    }

    try {
      const buf = await runtime.storage.readAudio(parsedName.data);
      res.writeHead(200, {
        'Content-Type': 'audio/mpeg',
        'Content-Length': String(buf.length),
        'Content-Disposition': `inline; filename="${parsedName.data}"`,
        'Cache-Control': 'no-store',
      });
      res.end(buf);
    } catch {
      sendJson(res, 404, { error: 'Audio file not found.' });
    }
    return;
  }

  if (url.pathname !== '/mcp') {
    sendJson(res, 404, { error: 'Not found' });
    return;
  }

  // Authenticate all MCP requests with Bearer token (static MCP_AUTH_TOKEN or OAuth 2.1 access token)
  const auth = verifyBearerAuthHeader(req.headers.authorization, runtime.config.mcpAuthToken, (t) =>
    oauth.verifyAccessToken(t),
  );
  if (!auth.authorized) {
    res.setHeader(
      'WWW-Authenticate',
      `Bearer realm="wonderverse-mcp", resource_metadata="${baseUrl}/.well-known/oauth-protected-resource"`,
    );
    sendJson(res, 401, {
      error: 'Unauthorized',
      message: auth.reason ?? 'Authentication required.',
    });
    return;
  }

  if (req.method === 'POST') {
    let parsedBody: unknown;
    try {
      parsedBody = await readJsonBody(req, MAX_BODY_BYTES);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Invalid JSON body';
      const status = msg.includes('too large') ? 413 : 400;
      sendJson(res, status, {
        jsonrpc: '2.0',
        error: { code: -32700, message: msg },
        id: null,
      });
      return;
    }

    const mcpServer = createWonderVerseMcpServer(runtime, { publicBaseUrl: baseUrl });
    const transport = new StreamableHTTPServerTransport();

    res.on('close', () => {
      void transport.close();
      void mcpServer.close();
    });

    await mcpServer.connect(transport);
    await transport.handleRequest(req, res, parsedBody);
    return;
  }

  if (req.method === 'GET' || req.method === 'DELETE') {
    sendJson(res, 405, {
      jsonrpc: '2.0',
      error: {
        code: -32000,
        message: 'Method not allowed in stateless Streamable HTTP mode. Use POST /mcp.',
      },
      id: null,
    });
    return;
  }

  sendJson(res, 405, { error: 'Method not allowed' });
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
  const json = JSON.stringify(body);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json',
    'Cache-Control': 'no-store',
  });
  res.end(json);
}

async function readRawBody(req: IncomingMessage, maxBytes: number): Promise<string> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      throw new Error(`Request body too large (max ${maxBytes} bytes).`);
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks).toString('utf8').trim();
}

async function readJsonBody(req: IncomingMessage, maxBytes: number): Promise<unknown> {
  const raw = await readRawBody(req, maxBytes);
  if (!raw) {
    throw new Error('Empty request body.');
  }
  return JSON.parse(raw);
}

async function readFormBody(req: IncomingMessage, maxBytes: number): Promise<URLSearchParams> {
  const raw = await readRawBody(req, maxBytes);
  return new URLSearchParams(raw);
}
