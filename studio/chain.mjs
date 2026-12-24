// Robinhood Chain access: providers with retry and fail-over, Multicall3, ABIs.
import dns from 'node:dns'
import { JsonRpcProvider, Interface } from 'ethers'
import { CONFIG, ADDR } from './config.mjs'

dns.setDefaultResultOrder('ipv4first') // some networks hang on IPv6 to the public RPC

const providers = CONFIG.rpcUrls.map((url) => ({ url, p: new JsonRpcProvider(url, CONFIG.chainId, { staticNetwork: true, batchMaxCount: 20 }), coolUntil: 0, fails: 0 }))
export const health = { block: 0 }

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
export async function rpc(fn, tries = 4) {
  let last
  for (let i = 0; i < tries; i++) {
    const now = Date.now()
    const entry = providers.find((x) => x.coolUntil < now) || providers[i % providers.length]
    try {
      const out = await fn(entry.p)
      entry.fails = 0
      return out
    } catch (e) {
      last = e
      if (e?.code === 'CALL_EXCEPTION') throw e // a revert is an answer, not an outage
      entry.fails++
      if (entry.fails >= 3) entry.coolUntil = Date.now() + 30_000
      await sleep(400 * (i + 1))
    }
  }
  throw last
}

export const ERC20 = new Interface([
  'function balanceOf(address) view returns (uint256)',
  'function decimals() view returns (uint8)',
  'function transfer(address,uint256) returns (bool)',
  'event Transfer(address indexed from, address indexed to, uint256 value)',
])
export const PONS_CURVE = new Interface([
  'function getReserves() view returns (uint256 quoteReserve, uint256 tokenReserve)',
  'function graduated() view returns (bool)',
  'function feeBps() view returns (uint256)',
  'function creatorTaxBps() view returns (uint256)',
])
export const QUOTER = new Interface([
  'function quoteExactInputSingle((address tokenIn,address tokenOut,uint256 amountIn,uint24 fee,uint160 sqrtPriceLimitX96)) returns (uint256 amountOut,uint160 sqrtPriceX96After,uint32 initializedTicksCrossed,uint256 gasEstimate)',
])
const MULTI = new Interface([
  'function aggregate3((address target,bool allowFailure,bytes callData)[] calls) payable returns ((bool success,bytes returnData)[])',
])

/** calls: [{ target, iface, fn, args }] -> decoded results (null when a call failed). */
export async function multicall(calls) {
  const data = MULTI.encodeFunctionData('aggregate3', [calls.map((c) => ({ target: c.target, allowFailure: true, callData: c.iface.encodeFunctionData(c.fn, c.args || []) }))])
  const raw = await rpc((p) => p.call({ to: ADDR.multicall, data }))
  const [res] = MULTI.decodeFunctionResult('aggregate3', raw)
  return res.map((r, k) => {
    const c = calls[k]
    if (!r.success || r.returnData === '0x') return null
    try { const d = c.iface.decodeFunctionResult(c.fn, r.returnData); return d.length === 1 ? d[0] : d } catch { return null }
  })
}
export const blockNumber = async () => { const b = await rpc((p) => p.getBlockNumber()); health.block = b; return b }
