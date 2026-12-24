// Robinhood Chain + Pons v2 addresses (docs.ponsfamily.com/v2#contracts) and where the studio keeps its files.
import path from 'node:path'
const env = (k, d) => (process.env[k] ?? d)
export const CONFIG = {
  dataDir: path.join(env('KAVALO_STUDIO_DIR', path.resolve('.data')), 'studio'),
  rpcUrls: env('KAVALO_RPC_URLS', 'https://rpc.mainnet.chain.robinhood.com').split(',').map((s) => s.trim()).filter(Boolean),
  chainId: 4663,
  chainName: 'Robinhood Chain',
  explorer: env('KAVALO_EXPLORER', 'https://robinhoodchain.blockscout.com'),
  tokenSymbol: 'KAVALO',
}
export const ADDR = {
  multicall: '0xcA11bde05977b3631167028862bE2a173976CA11',
  quoter: '0x33e885ed0ec9bf04ecfb19341582aadcb4c8a9e7',
  weth: '0x0Bd7D308f8E1639FAb988df18A8011f41EAcAD73',
  usdg: '0x5fc5360D0400a0Fd4f2af552ADD042D716F1d168',
  ponsFactory: '0x7eD598BcEf8bd9Edd8C97A195C6d13f40801EC7e',
  dead: '0x000000000000000000000000000000000000dEaD',
}
