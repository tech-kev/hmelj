// Hmelj — a stand-in OpenID Connect provider, so sign-in with OIDC
// (server/oidc.js) can be tested without Authentik, Keycloak or a browser.
//
// Shaped like Authentik on purpose — the issuer is an app-specific path with a
// trailing slash, and the endpoints sit beside it rather than under it — since
// that is the layout most likely to trip up URL handling. It implements the
// authorization code flow with PKCE, nonce, userinfo and an end-session
// endpoint, and is strict where a real provider is: a request that is not
// well-formed fails here, so every test that completes a sign-in also proves
// Hmelj's requests were right.
//
// Knobs (set on `mock.state` between sign-ins):
//   user            — the claims of whoever "signs in" next ({ sub, preferred_username, … })
//   redirectUris    — the registered redirect URIs; anything else is refused
//   requireSecret   — null = a public client: a request carrying a secret is
//                     REFUSED, as a public-client registration does. A string =
//                     a confidential client that must authenticate with it.
//   authMethods     — token_endpoint_auth_methods_supported in discovery
//   authorizeError  — answer the authorization request with ?error=<this>
//   tamper          — fn(idTokenClaims) to bend the next ID token (wrong nonce, aud, …)
//   claimsInIdToken — false: the ID token carries only the protocol claims and
//                     the profile is only at userinfo (some IdPs' default)
//   userinfoSub     — make userinfo describe a different subject
//   secretsSeen     — counter: token requests that carried a client secret
//   lastAuthorize   — the query of the last authorization request
import http from 'http';
import crypto from 'crypto';

const b64url = (b) => Buffer.from(b).toString('base64url');

export async function startMockOidc({ clientId = 'hmelj' } = {}) {
  const codes = new Map();  // code -> { challenge, redirectUri, nonce, user, tamper }
  const tokens = new Map(); // access token -> claims
  const state = {
    user: null,
    redirectUris: [],
    requireSecret: null,
    authMethods: ['client_secret_basic', 'client_secret_post'],
    authorizeError: null,
    tamper: null,
    claimsInIdToken: true,
    userinfoSub: null,
    secretsSeen: 0,
    lastAuthorize: null,
  };

  let origin = '';
  const issuer = () => `${origin}/application/o/hmelj/`;

  const readBody = (req) => new Promise((resolve) => {
    let b = '';
    req.on('data', (c) => { b += c; });
    req.on('end', () => resolve(new URLSearchParams(b)));
  });

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, origin);
    const json = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };

    if (url.pathname === '/application/o/hmelj/.well-known/openid-configuration') {
      return json(200, {
        issuer: issuer(),
        authorization_endpoint: `${origin}/application/o/authorize/`,
        token_endpoint: `${origin}/application/o/token/`,
        userinfo_endpoint: `${origin}/application/o/userinfo/`,
        end_session_endpoint: `${origin}/application/o/hmelj/end-session/`,
        response_types_supported: ['code'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: state.authMethods,
      });
    }

    if (url.pathname === '/application/o/authorize/') {
      const q = url.searchParams;
      state.lastAuthorize = Object.fromEntries(q);
      for (const k of ['client_id', 'response_type', 'redirect_uri', 'scope', 'state', 'nonce', 'code_challenge', 'code_challenge_method']) {
        if (!q.get(k)) return json(400, { error: 'invalid_request', error_description: `missing ${k}` });
      }
      if (q.get('client_id') !== clientId) return json(400, { error: 'invalid_client' });
      if (q.get('response_type') !== 'code') return json(400, { error: 'unsupported_response_type' });
      if (q.get('code_challenge_method') !== 'S256') return json(400, { error: 'invalid_request', error_description: 'PKCE must be S256' });
      if (!q.get('scope').split(' ').includes('openid')) return json(400, { error: 'invalid_scope', error_description: 'openid missing' });
      // A real IdP shows an error page here, and never redirects to an
      // unregistered URI — that is the whole point of registering it.
      if (!state.redirectUris.includes(q.get('redirect_uri'))) return json(400, { error: 'invalid_request', error_description: 'redirect_uri not registered' });

      const back = new URL(q.get('redirect_uri'));
      back.searchParams.set('state', q.get('state'));
      if (state.authorizeError) {
        back.searchParams.set('error', state.authorizeError);
        back.searchParams.set('error_description', 'The user did not consent.');
      } else {
        const code = 'code_' + crypto.randomBytes(8).toString('hex');
        codes.set(code, { challenge: q.get('code_challenge'), redirectUri: q.get('redirect_uri'), nonce: q.get('nonce'), user: { ...state.user }, tamper: state.tamper });
        back.searchParams.set('code', code);
      }
      res.writeHead(302, { Location: back.toString() });
      return res.end();
    }

    if (url.pathname === '/application/o/token/' && req.method === 'POST') {
      const body = await readBody(req);
      let id = body.get('client_id');
      let secret = body.get('client_secret');
      const basic = /^Basic (.+)$/.exec(req.headers.authorization || '');
      if (basic) {
        const [u, p] = Buffer.from(basic[1], 'base64').toString().split(':');
        id = decodeURIComponent(u.replace(/\+/g, ' '));
        secret = decodeURIComponent(p.replace(/\+/g, ' '));
      }
      if (secret) state.secretsSeen++;
      if (id !== clientId) return json(401, { error: 'invalid_client', error_description: 'unknown client' });
      if (state.requireSecret ? secret !== state.requireSecret : secret) {
        return json(401, { error: 'invalid_client', error_description: state.requireSecret ? 'wrong or missing client secret' : 'a public client has no secret' });
      }
      if (body.get('grant_type') !== 'authorization_code') return json(400, { error: 'unsupported_grant_type' });
      const c = codes.get(body.get('code'));
      codes.delete(body.get('code')); // single use
      if (!c) return json(400, { error: 'invalid_grant', error_description: 'unknown or used code' });
      if (body.get('redirect_uri') !== c.redirectUri) return json(400, { error: 'invalid_grant', error_description: 'redirect_uri differs' });
      const verifier = body.get('code_verifier') || '';
      if (b64url(crypto.createHash('sha256').update(verifier).digest()) !== c.challenge) {
        return json(400, { error: 'invalid_grant', error_description: 'PKCE verification failed' });
      }
      const now = Math.floor(Date.now() / 1000);
      const { sub, ...profile } = c.user;
      const claims = {
        iss: issuer(), sub, aud: clientId, exp: now + 300, iat: now, auth_time: now, nonce: c.nonce,
        ...(state.claimsInIdToken ? profile : {}),
      };
      if (c.tamper) c.tamper(claims);
      const accessToken = 'at_' + crypto.randomBytes(8).toString('hex');
      tokens.set(accessToken, { sub: state.userinfoSub || sub, ...profile });
      // Signed with nothing a verifier could accept — server/oidc.js must not
      // need one (see "Why there is no JWT library" there).
      const idToken = [b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT', kid: 'mock' })), b64url(JSON.stringify(claims)), b64url('not-a-signature')].join('.');
      return json(200, { access_token: accessToken, token_type: 'Bearer', expires_in: 300, id_token: idToken, scope: 'openid profile email' });
    }

    if (url.pathname === '/application/o/userinfo/') {
      const t = /^Bearer (.+)$/.exec(req.headers.authorization || '')?.[1];
      const claims = t && tokens.get(t);
      if (!claims) return json(401, { error: 'invalid_token' });
      return json(200, claims);
    }

    if (url.pathname === '/application/o/hmelj/end-session/') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      return res.end('<p>You have been signed out.</p>');
    }

    json(404, { error: 'not_found' });
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  origin = `http://127.0.0.1:${server.address().port}`;
  return { issuer: issuer(), origin, clientId, state, close: () => new Promise((r) => server.close(r)) };
}
