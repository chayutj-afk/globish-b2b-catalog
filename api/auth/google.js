// GET /api/auth/google?next=/path → redirect to Google sign-in (company accounts only).
const crypto = require('crypto');
const { STATE_COOKIE, cookieHeader, sendError, previewOrigin, selfOrigin, appOrigin } = require('../../lib/core/session');
const { authUrl } = require('../../lib/core/oauth');

function safeNext(v) {
  const s = String(v || '/');
  if (!s.startsWith('/') || s.startsWith('//')) return '/';
  // The catalog is never the landing page: a sign-in that started there (an old bookmark from when the site
  // was only the catalog, or a session that ended on that tab) opens the home page.
  if (/^\/(catalog|2026B2BStandardCatalog\.html)([/?#]|$)/i.test(s)) return '/';
  return s.slice(0, 200);
}

module.exports = async function handler(req, res) {
  try {
    const next = safeNext(req.query && req.query.next);
    // On a Preview deployment: sign in on production, which sends the person back here (see lib/core/session.js).
    const self = selfOrigin(req), app = appOrigin();
    if (app && self !== app && previewOrigin(self)) {
      res.setHeader('Cache-Control', 'no-store');
      res.writeHead(302, { Location: `${app}/api/auth/google?next=${encodeURIComponent(next)}&return=${encodeURIComponent(self)}` });
      return res.end();
    }
    const ret = previewOrigin(req.query && req.query.return);
    const nonce = crypto.randomBytes(16).toString('base64url');
    const state = `${nonce}.${Buffer.from(next).toString('base64url')}${ret ? '.' + Buffer.from(ret).toString('base64url') : ''}`;
    res.setHeader('Set-Cookie', cookieHeader(STATE_COOKIE, nonce, 600));
    res.setHeader('Cache-Control', 'no-store');
    res.writeHead(302, { Location: authUrl(req, state) });
    res.end();
  } catch (e) {
    sendError(res, e);
  }
};
