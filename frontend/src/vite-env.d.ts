/// <reference types="vite/client" />

import type { Cip30WalletApi } from "@meshsdk/core";

/** What a CIP-30 wallet extension injects under `window.cardano.<id>`. */
export type WalletExtension = {
  name: string;
  icon: string;
  apiVersion: string;
  enable(): Promise<Cip30WalletApi>;
};

declare global {
  interface ImportMetaEnv {
    readonly VITE_CARDANO_NETWORK?: string;
    readonly VITE_BLOCKFROST_PROJECT_ID?: string;
    readonly VITE_CHAIN_URL?: string;
    readonly VITE_CHAIN_DIALECT?: string;
    readonly VITE_SETTINGS_DEPLOYMENT?: string;
  }

  interface Window {
    cardano?: Record<string, WalletExtension | undefined>;
  }
}
