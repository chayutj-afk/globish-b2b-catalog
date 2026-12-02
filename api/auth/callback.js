// GET /api/auth/callback?code&state → verify the Google account, set the session cookie.
const { STATE_COOKIE, parseCookies, domain, domainOk, issue, clearHeader, previewOrigin, handoffToken, readHandoff } = require('../../lib/core/session');
const { profileFromCode } = require('../../lib/core/oauth');
const users = require('../../lib/users/users');

function back(res, path, cookies) {
  res.setHeader('Set-Cookie', cookies);
  res.setHeader('Cache-Control', 'no-store');
  res.writeHead(302, { Location: path });
  res.end();
}

module.exports = async function handler(req, res) {
  const clearState = clearHeader(STATE_COOKIE);
  try {
    const { code, state, error, handoff } = req.query || {};
    const safe = (s) => (String(s || '').startsWith('/') && !String(s).startsWith('//') ? String(s).slice(0, 200) : '/');
    // Back on a Preview deployment from production's sign-in: a one-minute token for this host only.
    if (handoff) {
      const p = readHandoff(String(handoff), req);
      if (!p) return back(res, '/signin.html?error=state', [clearState]);
      return back(res, safe(req.query.next), [clearState, issue(p.email, p.name).header]);
    }
    if (error) return back(res, '/signin.html?error=denied', [clearState]);
    const [nonce, nextB64, retB64] = String(state || '').split('.');
    const expected = parseCookies(req)[STATE_COOKIE];
    if (!code || !nonce || !expected || nonce !== expected) {
      return back(res, '/signin.html?error=state', [clearState]);
    }
    const p = await profileFromCode(req, String(code));
    if (!p || !p.email || p.email_verified === false || !domainOk(p.email) ||
        (p.hd && String(p.hd).toLowerCase() !== domain())) {
      return back(res, '/signin.html?error=domain', [clearState]);
    }
    let next = '/';
    try { next = Buffer.from(nextB64 || '', 'base64url').toString('utf8') || '/'; } catch { next = '/'; }
    if (!next.startsWith('/') || next.startsWith('//')) next = '/';
    const { header } = issue(p.email, p.name);
    await users.touch(p.email, p.name, p.sub); // record the sign-in (a new person waits for an admin); sub = Google id, used to tag in Chat
    let ret = '';
    try { ret = previewOrigin(Buffer.from(retB64 || '', 'base64url').toString('utf8')); } catch { ret = ''; }
    if (ret) return back(res, `${ret}/api/auth/callback?handoff=${encodeURIComponent(handoffToken(p.email, p.name, ret))}&next=${encodeURIComponent(next)}`, [clearState, header]);
    return back(res, next, [clearState, header]);
  } catch (e) {
    console.error(e);
    return back(res, '/signin.html?error=callback', [clearState]);
  }
};
