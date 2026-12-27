import crypto from 'node:crypto';
import { constantTimeTokenMatch } from './auth.js';

interface RegisteredClient {
  clientId: string;
  redirectUris: string[];
  createdAtMs: number;
}

interface PendingAuthCode {
  code: string;
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  createdAtMs: number;
}

const ALLOWED_CALLBACK_HOSTS = new Set(['claude.ai', 'claude.com', '127.0.0.1', 'localhost']);

/**
 * Lightweight, dependency-free OAuth 2.1 + PKCE (S256) + Dynamic Client Registration
 * provider for remote MCP clients such as Claude Free / Claude Android.
 */
export class McpOAuthProvider {
  private readonly clients = new Map<string, RegisteredClient>();
  private readonly authCodes = new Map<string, PendingAuthCode>();

  constructor(private readonly masterSecret: string | undefined) {}

  isAllowedRedirectUri(rawUri: string): boolean {
    try {
      const u = new URL(rawUri);
      if (u.protocol === 'https:' && ALLOWED_CALLBACK_HOSTS.has(u.hostname)) {
        return true;
      }
      if (u.protocol === 'http:' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost')) {
        return true;
      }
      return false;
    } catch {
      return false;
    }
  }

  registerClient(redirectUris: unknown): { client_id: string; redirect_uris: string[] } {
    if (!Array.isArray(redirectUris) || redirectUris.length === 0) {
      throw new Error('redirect_uris must be a non-empty array.');
    }
    const validated: string[] = [];
    for (const uri of redirectUris) {
      if (typeof uri !== 'string' || !this.isAllowedRedirectUri(uri)) {
        throw new Error('Redirect URI is not allowed.');
      }
      validated.push(uri);
    }

    const clientId = `wv_client_${crypto.randomUUID()}`;
    this.clients.set(clientId, {
      clientId,
      redirectUris: validated,
      createdAtMs: Date.now(),
    });
    return { client_id: clientId, redirect_uris: validated };
  }

  isValidClientRequest(clientId: string, redirectUri: string): boolean {
    if (!this.isAllowedRedirectUri(redirectUri)) return false;
    const registered = this.clients.get(clientId);
    if (registered) {
      return registered.redirectUris.includes(redirectUri);
    }
    // Also allow pre-configured or CIMD/stateless Claude callbacks to survive server restarts
    return redirectUri.startsWith('https://claude.ai/') || redirectUri.startsWith('https://claude.com/');
  }

  issueAuthorizationCode(params: {
    passphrase: string;
    clientId: string;
    redirectUri: string;
    codeChallenge: string;
    codeChallengeMethod: string;
  }): string | null {
    if (!this.masterSecret) return null;
    const normalizedPassphrase = normalizeSubmittedPassphrase(params.passphrase);
    if (!constantTimeTokenMatch(normalizedPassphrase, this.masterSecret)) {
      return null;
    }
    if (params.codeChallengeMethod !== 'S256' || !params.codeChallenge) {
      throw new Error('PKCE S256 code_challenge is required.');
    }
    if (!this.isValidClientRequest(params.clientId, params.redirectUri)) {
      throw new Error('Invalid client_id or redirect_uri.');
    }

    const code = crypto.randomBytes(32).toString('base64url');
    this.authCodes.set(code, {
      code,
      clientId: params.clientId,
      redirectUri: params.redirectUri,
      codeChallenge: params.codeChallenge,
      createdAtMs: Date.now(),
    });
    return code;
  }

  exchangeCodeForToken(params: {
    code: string;
    clientId: string;
    redirectUri: string;
    codeVerifier: string;
  }): { access_token: string; token_type: 'Bearer'; expires_in: number } | null {
    if (!this.masterSecret) return null;
    const pending = this.authCodes.get(params.code);
    if (!pending) return null;
    this.authCodes.delete(params.code); // single-use

    if (Date.now() - pending.createdAtMs > 5 * 60_000) {
      return null;
    }
    if (pending.clientId !== params.clientId || pending.redirectUri !== params.redirectUri) {
      return null;
    }

    const computedChallenge = crypto
      .createHash('sha256')
      .update(params.codeVerifier, 'utf8')
      .digest('base64url');

    if (!constantTimeTokenMatch(computedChallenge, pending.codeChallenge)) {
      return null;
    }

    const expiresIn = 86_400; // 24 hours
    const exp = Math.floor(Date.now() / 1000) + expiresIn;
    const payload = Buffer.from(JSON.stringify({ sub: params.clientId, exp }), 'utf8').toString(
      'base64url',
    );
    const sig = crypto
      .createHmac('sha256', `oauth:${this.masterSecret}`)
      .update(payload, 'utf8')
      .digest('base64url');

    return {
      access_token: `${payload}.${sig}`,
      token_type: 'Bearer',
      expires_in: expiresIn,
    };
  }

  verifyAccessToken(token: string): boolean {
    if (!this.masterSecret) return false;
    const parts = token.split('.');
    if (parts.length !== 2 || !parts[0] || !parts[1]) return false;

    const expectedSig = crypto
      .createHmac('sha256', `oauth:${this.masterSecret}`)
      .update(parts[0], 'utf8')
      .digest('base64url');

    if (!constantTimeTokenMatch(parts[1], expectedSig)) return false;

    try {
      const parsed = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8')) as {
        exp?: number;
      };
      return typeof parsed.exp === 'number' && Math.floor(Date.now() / 1000) <= parsed.exp;
    } catch {
      return false;
    }
  }
}

function normalizeSubmittedPassphrase(raw: string): string {
  let val = raw.trim();
  if (/^Bearer\s+/i.test(val)) {
    val = val.replace(/^Bearer\s+/i, '').trim();
  }
  if (
    (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
    (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
  ) {
    val = val.slice(1, -1).trim();
  }
  return val;
}

export function renderAuthorizeHtml(params: {
  clientId: string;
  redirectUri: string;
  state: string;
  codeChallenge: string;
  codeChallengeMethod: string;
  errorMessage?: string;
}): string {
  const esc = (s: string) =>
    s
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Authorize WonderVerse MCP Connector</title>
  <style>
    body { font-family: system-ui, sans-serif; max-width: 420px; margin: 48px auto; padding: 0 16px; color: #111; }
    .card { border: 1px solid #ddd; border-radius: 12px; padding: 24px; }
    h1 { font-size: 1.25rem; margin-top: 0; }
    label { display: block; font-weight: 600; margin: 16px 0 6px; }
    input[type=password] { width: 100%; padding: 10px; box-sizing: border-box; border: 1px solid #bbb; border-radius: 8px; }
    button { margin-top: 16px; width: 100%; padding: 12px; border: 0; border-radius: 8px; background: #111; color: #fff; font-weight: 600; cursor: pointer; }
    .err { color: #b91c1c; background: #fee2e2; padding: 10px; border-radius: 8px; margin-bottom: 12px; font-size: 0.9rem; }
    .note { color: #555; font-size: 0.85rem; margin-top: 12px; }
  </style>
</head>
<body>
  <div class="card">
    <h1>WonderVerse AI Voice Connector</h1>
    <p>Enter your <code>MCP_AUTH_TOKEN</code> to authorize this remote MCP connection.</p>
    ${params.errorMessage ? `<div class="err">${esc(params.errorMessage)}</div>` : ''}
    <form method="POST" action="/authorize">
      <input type="hidden" name="client_id" value="${esc(params.clientId)}" />
      <input type="hidden" name="redirect_uri" value="${esc(params.redirectUri)}" />
      <input type="hidden" name="state" value="${esc(params.state)}" />
      <input type="hidden" name="code_challenge" value="${esc(params.codeChallenge)}" />
      <input type="hidden" name="code_challenge_method" value="${esc(params.codeChallengeMethod)}" />
      <label for="passphrase">MCP Auth Token</label>
      <input id="passphrase" name="passphrase" type="password" required autocomplete="new-password" spellcheck="false" />
      <button type="submit">Authorize Connector</button>
    </form>
    <p class="note">Free-tier locked to <code>fish-audio/s3-pro:free</code>. Your OpenRouter API key stays on your local server.</p>
  </div>
</body>
</html>`;
}
