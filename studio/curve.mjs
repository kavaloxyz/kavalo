// Pons bonding-curve math from the curve's own reserves, fee and creator tax.
// Used for paper fills and for valuing memes; real trades are simulated on chain before signing.
import { multicall, PONS_CURVE } from './chain.mjs'

export async function curveState(curves) {
  const uniq = [...new Set(curves)]
  const res = await multicall(uniq.flatMap((c) => [
    { target: c, iface: PONS_CURVE, fn: 'getReserves' },
    { target: c, iface: PONS_CURVE, fn: 'feeBps' },
    { target: c, iface: PONS_CURVE, fn: 'creatorTaxBps' },
    { target: c, iface: PONS_CURVE, fn: 'graduated' },
  ]))
  const out = {}
  uniq.forEach((c, i) => {
    const r = res[i * 4]
    if (!r) return
    out[c] = { q: BigInt(r[0]), t: BigInt(r[1]), feeBps: Number(res[i * 4 + 1] ?? 100), taxBps: Number(res[i * 4 + 2] ?? 0), graduated: !!res[i * 4 + 3] }
  })
  return out
}

const keep = (s) => BigInt(10_000 - s.feeBps - s.taxBps)
/** wei of ETH in -> token units out */
export function buyOut(s, ethWei) {
  const net = (ethWei * keep(s)) / 10_000n
  return (s.t * net) / (s.q + net)
}
/** token units in -> wei of ETH out */
export function sellOut(s, tokens) {
  const gross = (s.q * tokens) / (s.t + tokens)
  return (gross * keep(s)) / 10_000n
}
