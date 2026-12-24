// Owner studio for kavalo.xyz. Mounted by the Kavalo server only when KAVALO_CA_PASSWORD is set.
// The owner's own browser wallet signs every transaction; this code never holds a key.
import { randomBytes, timingSafeEqual, createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import path from 'node:path'

const here = path.dirname(fileURLToPath(import.meta.url))

export async function mount(router, express, opts) {
  process.env.KAVALO_STUDIO_DIR = opts.home
  const { isAddress } = await import('ethers')
  const { ADDR, CONFIG } = await import('./config.mjs')
  const { rpc, blockNumber, health } = await import('./chain.mjs')
  const { load, save } = await import('./store.mjs')
  const { ca, setCa, tokenPublic, verifyBurn } = await import('./token.mjs')
  const { tokenMarket, buybackQuote, recordBuybackTx } = await import('./tools.mjs')

  const SITE = load('site', { launchAt: 0 })
  const sessions = new Map()
  setInterval(() => { const now = Date.now(); for (const [k, exp] of sessions) if (exp < now) sessions.delete(k) }, 3600_000).unref()
  const err = (m, status = 400) => Object.assign(new Error(m), { status })
  const pwOk = (p) => { const a = createHash('sha256').update(String(p || '')).digest(), b = createHash('sha256').update(opts.password).digest(); return timingSafeEqual(a, b) }
  const ipOf = (req) => String(req.headers['x-real-ip'] ?? req.socket.remoteAddress ?? '?')
  const hits = new Map()
  const limit = (req, n, ms) => { const k = ipOf(req), now = Date.now(), h = hits.get(k); if (!h || h.reset < now) hits.set(k, { n: 1, reset: now + ms }); else if (++h.n > n) throw err('Too many tries. Wait a few minutes.', 429); if (hits.size > 10_000) hits.clear() }
  const owner = (req) => { const s = req.headers['x-studio-session']; const exp = s && sessions.get(String(s)); if (!exp || exp < Date.now()) throw err('Session expired. Log in again.', 401) }
  const wrap = (fn) => async (req, res) => {
    try { res.setHeader('Cache-Control', 'no-store'); res.json(await fn(req)) }
    catch (e) { res.status(e.status || 500).json({ error: e.status ? e.message : 'Something went wrong on the server. Try again.' }); if (!e.status) console.error('studio', e) }
  }
  // the site's CA bar reads the same record the old /admin panel wrote
  const publish = () => opts.saveToken(ca() ? { ca: ca(), chain: CONFIG.chainName, buy: `https://ponsfamily.com/launchpad/${ca()}` } : null)
  // a CA posted earlier through /admin is picked up once
  try { const t = opts.tokenInfo(); if (!ca() && t?.ca && isAddress(t.ca)) setCa(t.ca) } catch {}

  async function burnCheck({ from, amount }) {
    const token = ca()
    if (!token) throw err('Post the CA first.')
    if (!isAddress(String(from || '')) || !/^\d{1,78}$/.test(String(amount || ''))) throw err('Bad request.')
    const pad = (h) => h.replace(/^0x/, '').padStart(64, '0')
    const data = '0xa9059cbb' + pad(ADDR.dead) + pad(BigInt(amount).toString(16))
    try {
      const [bal, eth] = await Promise.all([rpc((p) => p.call({ to: token, data: '0x70a08231' + pad(from) })), rpc((p) => p.getBalance(from))])
      const held = BigInt(bal), wei = BigInt(eth)
      if (BigInt(amount) > held) return { ok: false, reason: 'balance', held: held.toString() }
      if (wei === 0n) return { ok: false, reason: 'gas' }
      try { await rpc((p) => p.call({ from, to: token, data })) } catch (e) { return { ok: false, reason: 'revert', detail: String(e.shortMessage || e.message).slice(0, 160) } }
      return { ok: true, held: held.toString(), eth: wei.toString() }
    } catch { return { ok: null, reason: 'network' } }
  }

  const json = express.json({ limit: '8kb' })
  const page = readFileSync(path.join(here, 'panel.html'), 'utf8')
  const sendPage = (_req, res) => { res.setHeader('Cache-Control', 'no-store'); res.setHeader('X-Robots-Tag', 'noindex, nofollow'); res.type('html').send(page) }
  router.get('/studio', sendPage)
  router.get('/admin', (_req, res) => res.redirect(302, '/studio'))

  // public: what the site shows about the token
  router.get('/api/token', wrap(async () => ({ ...(await tokenPublic()), launchAt: SITE.launchAt || 0 })))

  router.post('/api/studio/login', json, wrap(async (req) => {
    limit(req, 8, 10 * 60_000)
    if (!pwOk(req.body?.password)) throw err('Wrong password.', 401)
    const s = randomBytes(24).toString('hex'); sessions.set(s, Date.now() + 12 * 3600_000)
    return { session: s }
  }))
  router.post('/api/studio/logout', wrap(async (req) => { sessions.delete(String(req.headers['x-studio-session'])); return { ok: true } }))
  router.get('/api/studio/state', wrap(async (req) => {
    owner(req)
    await blockNumber().catch(() => null)
    return { launchAt: SITE.launchAt || 0, tokenAddress: ca(), token: await tokenPublic(), health: { block: health.block }, site: opts.stats?.() ?? null }
  }))
  router.post('/api/studio/settings', json, wrap(async (req) => {
    owner(req); const b = req.body || {}
    if ('tokenAddress' in b) { setCa(b.tokenAddress); publish() }
    if ('launchAt' in b) { const t = b.launchAt ? new Date(b.launchAt).getTime() : 0; if (b.launchAt && !(t > 0)) throw err('That is not a date and time.'); SITE.launchAt = t; save('site', SITE) }
    return { tokenAddress: ca(), launchAt: SITE.launchAt || 0 }
  }))
  router.get('/api/studio/market', wrap(async (req) => { owner(req); return tokenMarket() }))
  router.post('/api/studio/buyback/quote', json, wrap(async (req) => { owner(req); return buybackQuote(req.body || {}) }))
  router.post('/api/studio/buyback/record', json, wrap(async (req) => { owner(req); return { ok: true, ...(await recordBuybackTx(req.body?.tx)) } }))
  router.post('/api/studio/burn', json, wrap(async (req) => { owner(req); return { ok: true, ...(await verifyBurn(req.body?.tx, req.body?.note)) } }))
  router.post('/api/studio/burn-check', json, wrap(async (req) => { owner(req); return burnCheck(req.body || {}) }))
  router.post('/api/studio/log', json, wrap(async (req) => { owner(req); const b = req.body || {}; console.error('studio-panel', JSON.stringify({ step: String(b.step || '').slice(0, 40), error: String(b.error || '').slice(0, 400), wallet: String(b.wallet || '').slice(0, 60) })); return { ok: true } }))
  return { ok: true }
}
