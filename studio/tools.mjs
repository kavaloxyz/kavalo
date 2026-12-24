// Studio wallet tools: $KAVALO price in dollars, a dollar-sized buyback that buys on the Pons curve through the
// Pons router and delivers straight to the dead address (one transaction), and on-chain checks before a
// buyback is logged. The owner's own browser wallet signs everything; the engine never holds a key here.
import { Interface, parseEther, formatEther, formatUnits, getAddress, isAddress, ZeroAddress, ZeroHash, zeroPadValue, id as topicOf } from 'ethers'
import { ADDR } from './config.mjs'
import { rpc, multicall, ERC20 } from './chain.mjs'
import { prices, refreshEth } from './price.mjs'
import { curveState, buyOut } from './curve.mjs'
import { ca, recordBuyback, isLogged } from './token.mjs'

const FACTORY = new Interface(['function getLaunchedToken(address token) view returns ((address token,address curve,address deployer,address creatorFeeRecipient,address pairToken,uint256 graduationThreshold,uint256 initialLiquidity,uint24 poolFee,int24 tickSpacing,uint16 creatorTaxBps,bool buybackEnabled,uint8 phase,uint256 sweptQuote,uint256 sweptTokens,bool exists))'])
// The router every Pons buy goes through. A curve buy with ETH is one step of kind 27:
// (27, ETH=0x0, token, curve, 0, 0, 0x0, extra=1 (native quote), 0x0, 0x0). Read from real buys on chain.
export const ROUTER = '0x65050A9b7E5075A2bA5cED7b1b64EE66262c40Dc'
const RIF = new Interface(['function swap((uint8 kind,address a1,address a2,address a3,uint24 fee,int24 tick,address a4,bytes extra,address a5,bytes32 b32)[] steps,address recipient,uint256 amountIn,uint256 minOut,uint256 deadline) payable returns (uint256)'])
const TRANSFER = topicOf('Transfer(address,address,uint256)')
const SLIPPAGE_BPS = 500n // 5%
const bad = (m) => Object.assign(new Error(m), { status: 400 })
const ethUsd = () => prices.ETH?.mid || prices.ETH?.bid || prices.ETH?.ask || null

let launched = { ca: null, curve: null, dec: 18 }
async function launchInfo() {
  const token = ca()
  if (!token) throw bad('Save the $KAVALO CA first.')
  if (launched.ca === token) return launched
  const [lt, dec] = await multicall([
    { target: ADDR.ponsFactory, iface: FACTORY, fn: 'getLaunchedToken', args: [token] },
    { target: token, iface: ERC20, fn: 'decimals' },
  ])
  if (!lt || !lt.exists) throw bad('This CA is not a Pons token.')
  launched = { ca: token, curve: getAddress(lt.curve), deployer: getAddress(lt.deployer), dec: Number(dec ?? 18) }
  return launched
}

/** price of one $KAVALO on its curve, in ETH and dollars */
export async function tokenMarket() {
  const L = await launchInfo()
  await refreshEth().catch(() => null)
  const st = (await curveState([L.curve]))[L.curve]
  if (!st) throw bad('Could not read the curve. Try again in a moment.')
  const priceEth = Number(formatEther(st.q)) / Number(formatUnits(st.t, L.dec))
  const e = ethUsd()
  return { ca: L.ca, curve: L.curve, deployer: L.deployer, router: ROUTER, decimals: L.dec, graduated: st.graduated, priceEth, priceUsd: e ? priceEth * e : null, ethUsd: e, feeBps: st.feeBps, taxBps: st.taxBps }
}

/** Build a buyback of `usd` dollars: buy $KAVALO on the curve, recipient = the dead address. */
export async function buybackQuote({ usd, from, to = ADDR.dead, slipBps }) {
  const SLIP = BigInt(Math.min(2000, Math.max(100, Math.round(Number(slipBps) || Number(SLIPPAGE_BPS)))))
  usd = Number(usd)
  const buying = to.toLowerCase() !== ADDR.dead.toLowerCase()
  if (!(usd >= 1 && usd <= 5000)) throw bad('Enter an amount between $1 and $5,000.')
  if (buying && !isAddress(to)) throw bad('Connect your wallet first.')
  // the Pons router rejects recipient = sender (BAD_ARGS); like the Pons page, a normal buy passes 0x0 = "to the sender"
  const rcpt = buying ? ZeroAddress : to
  const m = await tokenMarket()
  if (m.graduated) throw Object.assign(bad(buying ? '$KAVALO graduated off its curve. Buy it on Pons, it routes to the new pool.' : '$KAVALO has graduated off its Pons curve. Curve buybacks are closed; ask for the DEX route to be added.'), { graduated: true })
  if (!prices.ETH) throw bad('No ETH price yet. Try again in a minute.')
  const want = parseEther((usd / prices.ETH.ask).toFixed(18))
  const st = (await curveState([m.curve]))[m.curve]
  const step = [27, ZeroAddress, m.ca, m.curve, 0, 0, ZeroAddress, zeroPadValue('0x01', 32), ZeroAddress, ZeroHash]
  const deadline = Math.floor(Date.now() / 1000) + 900
  let out = buyOut(st, want), simulated = false, simError = null
  if (from && isAddress(from)) {
    try {
      const r = await rpc((p) => p.call({ from, to: ROUTER, value: want, data: RIF.encodeFunctionData('swap', [[step], rcpt, want, 0n, deadline]) }))
      out = RIF.decodeFunctionResult('swap', r)[0]; simulated = true
    } catch (e) { simError = e.shortMessage || e.message }
  }
  const min = (out * (10_000n - SLIP)) / 10_000n
  return {
    to: ROUTER, value: '0x' + want.toString(16), data: RIF.encodeFunctionData('swap', [[step], rcpt, want, min, deadline]), recipient: to,
    usd, eth: formatEther(want), ethUsd: prices.ETH.ask, tokens: formatUnits(out, m.decimals), minTokens: formatUnits(min, m.decimals),
    slippagePct: Number(SLIP) / 100, priceUsd: m.priceUsd, simulated, simError,
  }
}

/** Check a buyback tx on chain (sent to the Pons router, succeeded, $KAVALO landed at the dead address), then log it. */
export async function recordBuybackTx(rawTx) {
  const tx = String(rawTx || '').trim()
  if (!/^0x[0-9a-fA-F]{64}$/.test(tx)) throw bad('That is not a transaction hash.')
  if (isLogged(tx)) throw bad('This buyback is already logged.')
  const L = await launchInfo()
  const [r, t] = await Promise.all([rpc((p) => p.getTransactionReceipt(tx)), rpc((p) => p.getTransaction(tx))])
  if (!r || !t) throw bad('Transaction not found yet. Wait a few seconds and try again.')
  if (r.status !== 1) throw bad('This transaction failed on chain. Only gas was spent, nothing was bought.')
  if ((t.to || '').toLowerCase() !== ROUTER.toLowerCase()) throw bad('This is not a Pons buy transaction.')
  const deadTopic = zeroPadValue(ADDR.dead.toLowerCase(), 32).toLowerCase()
  const logs = r.logs.filter((l) => l.address.toLowerCase() === L.ca.toLowerCase() && l.topics[0] === TRANSFER && l.topics[2]?.toLowerCase() === deadTopic)
  if (!logs.length) throw bad('This buy did not send $KAVALO to the dead address.')
  const amount = logs.reduce((a, l) => a + BigInt(l.data), 0n)
  const burned = formatUnits(amount, L.dec)
  const spentEth = formatEther(t.value)
  const e = ethUsd()
  const usd = e ? +(Number(spentEth) * e).toFixed(2) : null
  recordBuyback({ usd, spentEth, burned, buyTx: tx, burnTx: tx, by: 'studio' })
  return { burned, spentEth, usd, tx }
}

/** for the site: is $KAVALO still on its curve, and how full is the curve (graduates at the threshold) */
let gradCache = { at: 0, ca: null, v: null }
export async function curveStatus() {
  const token = ca()
  if (!token) return null
  if (gradCache.ca === token && Date.now() - gradCache.at < 30_000) return gradCache.v
  try {
    const m = await tokenMarket()
    gradCache = { at: Date.now(), ca: token, v: { graduated: !!m.graduated } }
  } catch { gradCache = { at: Date.now(), ca: token, v: null } }
  return gradCache.v
}
