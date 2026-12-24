// ETH in dollars, quoted from the WETH/USDG Uniswap v3 pools on Robinhood Chain (QuoterV2). Cached for a minute.
import { parseEther, formatUnits } from 'ethers'
import { ADDR } from './config.mjs'
import { QUOTER, rpc } from './chain.mjs'

export const prices = { ETH: null }
let at = 0, fee = null
const quote = async (f) => {
  const data = QUOTER.encodeFunctionData('quoteExactInputSingle', [{ tokenIn: ADDR.weth, tokenOut: ADDR.usdg, amountIn: parseEther('0.05'), fee: f, sqrtPriceLimitX96: 0 }])
  const raw = await rpc((p) => p.call({ to: ADDR.quoter, data }), 2)
  return QUOTER.decodeFunctionResult('quoteExactInputSingle', raw)[0]
}
export async function refreshEth() {
  if (prices.ETH && Date.now() - at < 60_000) return prices.ETH
  let best = 0n
  for (const f of fee ? [fee] : [500, 3000, 100, 10000]) {
    try { const out = await quote(f); if (out > best) { best = out; fee = f } } catch {}
  }
  if (best > 0n) { const usd = Number(formatUnits(best, 6)) / 0.05; prices.ETH = { mid: usd, ask: usd, bid: usd }; at = Date.now() }
  else fee = null
  return prices.ETH
}
