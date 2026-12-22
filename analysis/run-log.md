# HyperEVM Shadow Bot — Run Log

All timestamps are UTC unless noted.

## 2026-12-22 — Setup

- **Repo/fork:** Forked `morpho-org/morpho-blue-liquidation-bot` to `myagentsmith95-oss/morpho-blue-liquidation-bot`; working repo per user is `myagentsmith95-oss/shadow-bot` (connected to Northflank), now `origin`; fork is remote `fork`; `upstream` = morpho-org. Upstream base commit `2b00762`. Branch pushed to both origin and fork.
- **Branch:** `feat/hyperevm-shadow-northflank`.
- **Baseline:** pnpm `11.0.9` via corepack; Foundry `1.5.1`. `pnpm install` ✅, `pnpm build` ✅.
- **Baseline tests:** `pnpm test:client` with `RPC_URL_1=https://cloudflare-eth.com` → 15/16 pass after our changes; one pre-existing fork test (`execute liquidation combining Pendle PT and 1inch liquidity venues`) fails on public RPC fork state (`viem-deal` sees zero collateral token). Default `eth.merkle.io` RPC returns HTTP 429 from this IP. No code regression from our changes.
- **Task 3 config:** `470785b feat(config): hyperevm focus markets + pricers` — added WHYPE/USDC, kHYPE/USDC, UBTC/USDC market IDs and `pricers: ["defillama", "chainlink", "uniswapV3"]`; `pnpm build:config` clean.
- **Northflank account:** New account with Sandbox/free plan and Owner API token.
  - **Project:** `hyperevm-shadow` created `2026-12-22T19:16:04Z` in region **`europe-west`** (Europe - West / London, GCP `europe-west2`). `europe-west-netherlands` (Amsterdam) was rejected by Northflank with `409 Region does not support free projects`. Earlier default project was empty and deleted to free the Sandbox project slot; no resources were lost.
  - **Database:** `hyperevm-shadow-db` (PostgreSQL 16), plan `nf-compute-20`, storage `4096 MB`, replicas `1`, region `europe-west`, status `running` at `2026-12-22T19:16:30Z`. Connection credentials stored only in local `~/.config/northflank/` files and later in Northflank secret env; not committed.
- **Task 5/6/7 code:** shadow-only mode (`SHADOW_MODE=1` required at startup), `ONLY_CHAIN_IDS` chain filter, two-source WS head watcher (`wss://hyperliquid-rpc.publicnode.com`, `wss://hyperliquid.drpc.org`), latency stamps (`headAt`/`decisionAt`/`simDoneAt`), Postgres + stdout `SHADOW_EVENT` sink, `Dockerfile.northflank`, `.dockerignore`. Local `docker build -f Dockerfile.northflank` succeeded (`2026-12-22`).
- **Zero-balance shadow key:** Generated locally; address `0x06D8a99D7b07346d10EDC22012225ccFa731C9e6`; HyperEVM balance verified `0` wei. Private key stored only in local `~/.config/northflank/shadow-private-key`.
- **Deployer key:** Generated locally; address `0xfE47795C170d4A6DCdF0ba4A6ef4972e2a9294F4`; awaiting human funding with ~$20–50 HYPE (only live spend). Private key stored only in local `~/.config/northflank/deployer-private-key`.
- **Service:** `hyperevm-shadow-bot` created `2026-12-22T19:48:51Z` in project `hyperevm-shadow` from `myagentsmith95-oss/shadow-bot`, branch `feat/hyperevm-shadow-northflank`, Dockerfile `/Dockerfile.northflank`, private port 3000 with `/health` readiness check, no public ingress. `nf-compute-50` was rejected by Northflank (`400 Deployment plan nf-compute-50 exceeds your free project deployment resource allowance`); runtime plan set to **`nf-compute-20`** (0.2 vCPU / 512 MB, $5.40/mo) with build plan `nf-compute-400-16`; DB `nf-compute-20` + service `nf-compute-20` projected ~$10.80/mo, within $20 Sandbox credit. `disabledCI=true` until secrets and executor are ready.
- **Funding estimate update:** Actual deployment gas estimate on HyperEVM at 0.1 gwei base fee: `381,924` gas ≈ `0.000038 HYPE` (~$0.0025). Recommended deployer funding **0.01 HYPE** (~$0.65), not 0.5 HYPE; ample safety margin.
- **Blockers awaiting human:** (1) fund deployer EOA (`0xfE47795C170d4A6DCdF0ba4A6ef4972e2a9294F4`) with ~0.01 HYPE on HyperEVM; (2) choose RPC provider for 14-day run (dedicated key vs public `https://rpc.hyperliquid.xyz/evm`).
