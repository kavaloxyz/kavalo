// $KAVALO: the contract address (set from /studio after launch), burns and buybacks.
import { getAddress, isAddress, formatUnits, id as topicOf } from 'ethers'
import { CONFIG, ADDR } from './config.mjs'
import { multicall, ERC20, rpc } from './chain.mjs'
import { load, save } from './store.mjs'

const T = load('token', { ca: '', burns: [] })
const mine = () => T.burns.filter((b) => T.ca && b.token?.toLowerCase() === T.ca.toLowerCase())
let dead = null, supply = null, readAt = 0

export function setCa(raw) {
  const v = String(raw || '').trim()
  if (v && !isAddress(v)) throw Object.assign(new Error('That is not a contract address.'), { status: 400 })
  T.ca = v ? getAddress(v.toLowerCase()) : ''
  dead = supply = null; readAt = 0
  save('token', T)
  return T.ca
}
/** a burn logged by hand from /studio */
export function addBurn(b) {
  T.burns.unshift({ token: T.ca, t: new Date().toISOString(), kind: 'manual', burned: String(b.amount || ''), burnTx: String(b.tx || ''), note: String(b.note || '').slice(0, 120) })
  T.burns.length = Math.min(T.burns.length, 200)
  readAt = 0; save('token', T)
}
/** a buyback the engine made and burned */
export function recordBuyback({ usd, spentEth, burned, buyTx, burnTx, by }) {
  T.burns.unshift({ token: T.ca, t: new Date().toISOString(), kind: 'buyback', burned, usd, spentEth, buyTx, burnTx, ...(by ? { by } : {}) })
  T.burns.length = Math.min(T.burns.length, 200)
  readAt = 0; save('token', T)
}
export const ca = () => T.ca
// a tx counts as logged only for the CA it belongs to, so switching the CA never blocks a check with a wrong message
export const isLogged = (tx) => mine().some((b) => (b.burnTx || '').toLowerCase() === String(tx).toLowerCase() || (b.buyTx || '').toLowerCase() === String(tx).toLowerCase())

/** Verify a burn tx on-chain: it must have succeeded and moved $KAVALO (the CA set in /studio) to the
 *  dead address. The amount comes from the chain, never from what someone types. */
const TRANSFER = topicOf('Transfer(address,address,uint256)')
export async function verifyBurn(rawTx, note = '') {
  const tx = String(rawTx || '').trim()
  const bad = (m) => Object.assign(new Error(m), { status: 400 })
  if (!T.ca) throw bad('Set the $KAVALO CA first.')
  if (!/^0x[0-9a-fA-F]{64}$/.test(tx)) throw bad('That is not a transaction hash.')
  if (mine().some((b) => (b.burnTx || '').toLowerCase() === tx.toLowerCase())) throw bad('This burn is already logged.')
  const r = await rpc((p) => p.getTransactionReceipt(tx))
  if (!r) throw bad('Transaction not found yet. Wait a few seconds and try again.')
  if (r.status !== 1) throw bad('This transaction failed on-chain, nothing was burned.')
  const deadTopic = '0x' + ADDR.dead.slice(2).toLowerCase().padStart(64, '0')
  const logs = r.logs.filter((l) => l.address.toLowerCase() === T.ca.toLowerCase() && l.topics[0] === TRANSFER && l.topics[2]?.toLowerCase() === deadTopic)
  if (!logs.length) {
    const other = r.logs.some((l) => l.topics[0] === TRANSFER && l.topics[2]?.toLowerCase() === deadTopic)
    throw bad(other ? 'This tx burned a different token, not $KAVALO.' : 'No $KAVALO was sent to the dead address in this tx (it may have sent ETH or gone to the wrong address).')
  }
  const amount = logs.reduce((a, l) => a + BigInt(l.data), 0n)
  const [dec] = await multicall([{ target: T.ca, iface: ERC20, fn: 'decimals' }])
  const burned = formatUnits(amount, Number(dec ?? 18))
  const from = getAddress('0x' + logs[0].topics[1].slice(26))
  T.burns.unshift({ token: T.ca, t: new Date().toISOString(), kind: 'manual', burned, burnTx: tx, from, note: String(note || '').slice(0, 120) })
  T.burns.length = Math.min(T.burns.length, 200)
  readAt = 0; save('token', T)
  return { burned, from, tx }
}

function totals() {
  const bb = mine().filter((b) => b.kind === 'buyback')
  const sum = (arr, k) => arr.reduce((a, b) => a + (Number(b[k]) || 0), 0)
  return {
    boughtEth: String(sum(bb, 'spentEth')), boughtUsd: sum(bb, 'usd'),
    burned: String(sum(mine(), 'burned')), runs: mine().length,
    bought: String(sum(bb, 'burned')), buybacks: bb.length,
    supply: supply ?? '0', supplyBurns: mine().filter((b) => b.kind === 'manual').length,
  }
}

export async function tokenPublic() {
  if (T.ca && Date.now() - readAt > 10 * 60_000) {
    try {
      const [d, s, dec] = await multicall([
        { target: T.ca, iface: ERC20, fn: 'balanceOf', args: [ADDR.dead] },
        { target: T.ca, iface: ERC20, fn: 'balanceOf', args: ['0x0000000000000000000000000000000000000000'] },
        { target: T.ca, iface: ERC20, fn: 'decimals' },
      ])
      const dd = Number(dec ?? 18)
      dead = d != null ? formatUnits(d, dd) : null
      supply = s != null ? formatUnits(s, dd) : null
      readAt = Date.now()
    } catch {}
  }
  return {
    live: !!T.ca, ca: T.ca || null, symbol: CONFIG.tokenSymbol,
    buy: T.ca ? `https://ponsfamily.com/launchpad/${T.ca}` : null,
    explorer: CONFIG.explorer, deadBalance: dead, totals: totals(), burns: mine().slice(0, 50),
  }
}
