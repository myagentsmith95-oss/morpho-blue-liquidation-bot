import { chainConfigs } from "@morpho-blue-liquidation-bot/config";
import dotenv from "dotenv";
import { type Address, createWalletClient, type Hex, http } from "viem";
import { privateKeyToAccount } from "viem/accounts";

import { deploy } from "./utils/deploy-executor.js";
import { parseOnlyChainIds } from "./utils/runtimeEnv.js";

async function run() {
  dotenv.config();

  let onlyChainIds: number[] | undefined;
  try {
    onlyChainIds = parseOnlyChainIds(process.env.ONLY_CHAIN_IDS);
  } catch (error) {
    console.error("[deploy] Invalid ONLY_CHAIN_IDS:", error);
    process.exit(1);
  }

  const configs = Object.entries(chainConfigs)
    .filter(([chainId]) => {
      if (onlyChainIds === undefined) return true;
      return onlyChainIds.includes(Number(chainId));
    })
    .map(([, config]) => config);

  if (configs.length === 0) {
    console.error("[deploy] No chains matched ONLY_CHAIN_IDS");
    process.exit(1);
  }

  for (const config of configs) {
    const chain = config.chain;
    const id = chain.id;

    const rpcUrl = process.env[`RPC_URL_${id}`] ?? chain.rpcUrls.default.http[0];
    const privateKey = process.env[`LIQUIDATION_PRIVATE_KEY_${id}`];

    if (!rpcUrl) {
      throw new Error(`RPC_URL_${id} is not set`);
    }
    if (!privateKey) {
      throw new Error(`LIQUIDATION_PRIVATE_KEY_${id} is not set`);
    }

    const client = createWalletClient({
      chain,
      transport: http(rpcUrl),
      account: privateKeyToAccount(privateKey as Hex),
    });

    const ownerOverride = process.env[`EXECUTOR_OWNER_${id}`];
    const owner = (ownerOverride ?? privateKeyToAccount(privateKey as Hex).address) as Address;
    await deploy(client, owner);
  }
}

void run();
