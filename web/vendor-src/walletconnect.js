// Bundled into web/landing/vendor/walletconnect.js (npm run build:wc). Loaded only when someone picks WalletConnect.
import { EthereumProvider } from "@walletconnect/ethereum-provider";

window.KavaloWalletConnect = {
  /** Opens the QR / wallet list and resolves with an EIP-1193 provider once a wallet approves. */
  async connect(projectId) {
    const provider = await EthereumProvider.init({
      projectId,
      chains: [1],
      optionalChains: [10, 56, 137, 8453, 42161],
      showQrModal: true,
      methods: ["eth_requestAccounts", "eth_accounts", "eth_chainId", "personal_sign"],
      events: ["accountsChanged", "chainChanged", "disconnect"],
      metadata: {
        name: "Kavalo",
        description: "Project workspace for teams and AI agents",
        url: location.origin,
        icons: [location.origin + "/img/logo-180.png"],
      },
    });
    await provider.connect();
    return provider;
  },
};
