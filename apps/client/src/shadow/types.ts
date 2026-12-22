import type { Address, Hex } from "viem";

export interface ShadowEvent {
  ts: string;
  blockNumber: string;
  chainId: number;
  marketId: Hex;
  borrower: Address;
  seized: string;
  repaid: string;
  estBonusUsd: string | null;
  venue: string | null;
  gasUsed: string;
  simOk: boolean;
  simError: string | null;
  headAt: string;
  decisionAt: string;
  simDoneAt: string;
}

export interface HeadContext {
  blockNumber: bigint;
  headAt: string;
  source?: string;
}

export type ShadowEventEmitter = (event: ShadowEvent) => void;
