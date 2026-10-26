import RLP from "rlp";
import crypto from "crypto";
import { baseDecode, baseEncode } from "@near-js/utils";

import { PendingWidthdrawData, TokenAsset } from "./types";
import { encodeReceiver, wait } from "./utils";
import { ApiError } from "./errors";

type RequestOptions = RequestInit & { endpoint?: string | string[]; retry?: number; retryDelay?: number };

/**
 * hex-mpc (https://mpc.hex-api.app, OpenAPI at /openapi.json): signs the bridge's deposits, withdrawals and clears,
 * relays them (it sends the NEAR txs and pays their gas), keeps the bridge registry, and proxies the NEAR Intents
 * solver relay. It replaces the old backend's bridge endpoints (`process_bridge_deposit`, `clear_completed_withdrawal`,
 * `auto_deposit_register`, `intent-solver`) and HOR (rpc1/rpc2.hotdao.ai).
 */
export const HEX_MPC_API = "https://mpc.hex-api.app";

/** hex-mpc's `/relay/deposit` answer */
export type RelayDepositResult = {
  status: "credited" | "already_credited" | "signed";
  chain_id: number;
  nonce: string;
  amount: string;
  token_id: string;
  receiver: string;
  intent_account: string;
  signature?: string;
  /** the `mt_deposit_call` hex-mpc sent, and the relay account that sent it */
  near_tx?: string;
  near_sender?: string;
};

/** hex-mpc's `/relay/clear` answer */
export type RelayClearResult = { status: "cleared"; hash: string; sender_id: string } | { status: "already_cleared" };

class OmniApi {
  headers: Record<string, string> = {};

  /** `api`: the HOT backend, for swap quotes and token lists only; `mpcApi`: hex-mpc, for everything the bridge does */
  constructor(readonly api: string[] = ["https://api0.herewallet.app", "https://api2.herewallet.app"], readonly mpcApi: string[] = [HEX_MPC_API]) {}

  setApiKey(apiKey: string) {
    this.headers["api-key"] = apiKey;
  }

  async request(req: RequestInfo, init: RequestOptions): Promise<Response> {
    try {
      const endpoints = Array.isArray(init.endpoint) ? init.endpoint : [init.endpoint];
      let error: Error | null = null;

      for (const endpoint of endpoints) {
        try {
          const headers = Object.assign(
            {
              "omni-version": `v2`,
              "Content-Type": "application/json",
              Referer: "https://near-intents.org",
              Origin: "https://near-intents.org",
            },
            init.headers,
            this.headers
          );

          const res = await fetch(`${endpoint}${req}`, { ...init, headers });
          if (!res.ok) {
            const text = await res.text().catch(() => "Unknown error");
            throw new ApiError(res.status, init.method as "GET" | "POST", `${endpoint}${req}`, text);
          }

          return res;
        } catch (e) {
          error = e as Error;
        }
      }

      throw error;
    } catch (finalError) {
      if (init.retry == null || init.retry <= 0) throw finalError;
      await wait(init.retryDelay || 1000);
      return this.request(req, { ...init, retry: init.retry - 1 });
    }
  }

  async requestRpc(req: RequestInfo, init: RequestOptions): Promise<Response> {
    if (!init.endpoint) init.endpoint = this.mpcApi;
    return await this.request(req, init);
  }

  async requestApi(req: RequestInfo, init: RequestOptions): Promise<Response> {
    if (!init.endpoint) init.endpoint = this.api;
    return await this.request(req, init);
  }

  /** @deprecated the old backend's withdrawal tracking; withdrawToken records withdrawals with `registerWithdrawal` */
  async notifyWithdrawal(nearTx: string) {
    await this.requestApi(`/api/v1/evm/bridge_withdrawal_hash?near_trx=${nearTx}`, {
      endpoint: "https://api.hot-labs.org",
      retryDelay: 2000,
      method: "GET",
      retry: 3,
    });
  }

  /**
   * The gasless withdrawals (paid through bridge-refuel.hot.tg) pending in omni, from hex-mpc's bridge history
   * (`GET /bridge/transfers`): chain, receiver (0x hex on EVM, omni's base58 elsewhere) and nonce.
   */
  async getPendingGaslessWithdrawals(): Promise<{ chain: number; receiver: string; nonce: string }[]> {
    const out: { chain: number; receiver: string; nonce: string }[] = [];
    let cursor: string | null = null;
    do {
      const query = `direction=withdrawal&status=pending&limit=200${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`;
      const res = await this.requestRpc(`/bridge/transfers?${query}`, { method: "GET", retry: 2 });
      const page: { items: { chain: string; receiver: string | null; nonce?: string; gasless?: boolean }[]; next_cursor: string | null } = await res.json();
      for (const row of page.items) if (row.gasless && row.receiver && row.nonce) out.push({ chain: Number(row.chain), receiver: row.receiver, nonce: row.nonce });
      cursor = page.next_cursor;
    } while (cursor);
    return out;
  }

  /** @deprecated the old backend's list; iterateWithdrawals reads `getPendingGaslessWithdrawals` */
  async getPendingsWithdrawals(): Promise<PendingWidthdrawData[]> {
    const res = await fetch("https://api0.herewallet.app/api/v1/transactions/hot_bridge_withdrawals");
    const { withdrawals } = await res.json();
    return withdrawals;
  }

  async getTokenAssets(): Promise<TokenAsset[]> {
    const res = await this.requestApi(`/api/v1/exchange/intent_tokens`, { method: "GET" });
    const { tokens } = await res.json();
    return tokens;
  }

  /** Server time for Stellar deposit nonces: seconds * 10^12, as a string */
  async getTime() {
    const res = await this.requestRpc("/v1/time", { method: "GET" });
    const { ts } = await res.json();
    return ts;
  }

  /** JSON-RPC call to the NEAR Intents solver relay (`publish_intents`, `get_status`) through hex-mpc, its answer as is */
  async solverRpc(method: string, params: unknown[]): Promise<{ result?: any; error?: { message?: string } }> {
    const res = await this.requestRpc("/intents/solver", { method: "POST", body: JSON.stringify({ id: "dontcare", jsonrpc: "2.0", method, params }) });
    return await res.json();
  }

  async getSwapQuoteExectOut(
    tokenIn: string,
    tokenOut: string,
    amount: bigint
  ): Promise<{
    quote_hashes: string[];
    signed_fee_quote: { payload: string; public_key: string; signature: string; standard: string };
    amount_in: string;
  }> {
    const res = await this.requestApi(`/api/v1/exchange/intent_quote_with_exact_amount_out`, {
      body: JSON.stringify({ token_in: tokenIn, token_out: tokenOut, exact_amount_out: amount.toString() }),
      method: "POST",
    });

    return await res.json();
  }

  async getSwapQuoteExectIn(
    senderId: string,
    tokenIn: string,
    tokenOut: string,
    amount: bigint
  ): Promise<{
    quote_hashes: string[];
    signed_fee_quote: { payload: string; public_key: string; signature: string; standard: string };
    quote: { signer_id: string; deadline: string; intents: any[]; nonce: string; verifying_contract: string };
  }> {
    const res = await this.requestApi(`/api/v1/exchange/intent_exact_swap_quote`, {
      body: JSON.stringify({ sender_id: senderId, token_in: tokenIn, token_out: tokenOut, exact_amount_in: amount.toString() }),
      method: "POST",
    });

    return await res.json();
  }

  /** Records the account's deposit receiver in hex-mpc's bridge registry (the old `auto_deposit_register`) */
  async registerDeposit(intentAccount: string) {
    await this.requestRpc("/bridge/register", { body: JSON.stringify({ intent_account: intentAccount }), method: "POST" });
  }

  /**
   * Records a withdrawal just made in hex-mpc's bridge registry, so a stuck one can be found and finished. `chain_id` is
   * omni's number (TON: 1117), `receiver` the target chain's address, `near_tx` the tx that published the intent.
   */
  async registerWithdrawal(args: { chain_id: number; nonce: string; receiver: string; intent_account?: string; near_tx?: string }): Promise<{ recorded: boolean }> {
    if (args.chain_id === 1111) args.chain_id = 1117;
    const res = await this.requestRpc("/bridge/withdrawals", { method: "POST", body: JSON.stringify(args) });
    return await res.json();
  }

  /**
   * hex-mpc checks the deposit on its source chain, signs it and sends `mt_deposit_call` itself, paying the gas.
   * `chain_id` is omni's number (TON: 1117), `token_id` / `receiver_id` omni's base58 forms; `source_tx`, when known,
   * links the credit to the deposit in the registry.
   */
  async relayDeposit(args: { chain_id: number; nonce: string; amount: string; token_id: string; receiver_id: string; intent_account: string; source_tx?: string }): Promise<RelayDepositResult> {
    const res = await this.requestRpc("/relay/deposit", { method: "POST", body: JSON.stringify(args), retry: 3, retryDelay: 10_000 });
    return await res.json();
  }

  /** hex-mpc signs and sends `clear_completed_withdrawal`; a 400 "Nonce was not used on target chain" until the payout lands */
  async relayClear(nonce: string): Promise<RelayClearResult> {
    const res = await this.requestRpc("/relay/clear", { method: "POST", body: JSON.stringify({ nonce }) });
    return await res.json();
  }

  async getBridgeTokens(): Promise<{ groups: Record<string, string[]>; liquidityContract: string }> {
    const res = await this.requestApi("/api/v1/exchange/intent_swap/groups", { method: "GET" });
    const { groups, stable_swap_contract } = await res.json();
    return { groups, liquidityContract: stable_swap_contract };
  }

  async estimateSwapStableGroup(
    intentAccount: string,
    group: Record<string, string>,
    intentTo: string,
    amount: number,
    mode?: "swap" | "bridge"
  ): Promise<{
    amountOut: bigint;
    quote_hashes: string[];
    quote: { signer_id: string; deadline: string; intents: any[]; nonce: string; verifying_contract: string };
    signed_fee_quote: { payload: string; public_key: string; signature: string; standard: string };
    fees: string;
  }> {
    const res = await this.requestApi("/api/v1/exchange/intent_swap_quote", {
      body: JSON.stringify({ token_out: intentTo, amount_in: amount, tokens_in: group, sender_id: intentAccount, mode }),
      method: "POST",
    });

    const result = await res.json();
    return {
      amountOut: BigInt(result.amount_out),
      quote_hashes: result.quote_hashes,
      signed_fee_quote: result.signed_fee_quote,
      quote: result.quote,
      fees: result.fees,
    };
  }

  async withdrawSign(nonce: string): Promise<string> {
    const res = await this.requestRpc("/withdraw/sign", { body: JSON.stringify({ nonce }), method: "POST", retryDelay: 3000, retry: 3 });
    const { signature } = await res.json();
    return signature;
  }

  async clearWithdrawSign(chain: number, nonce: string, receiverId: string): Promise<{ signature: string }> {
    const rec = baseDecode(encodeReceiver(chain, receiverId));
    const data = RLP.encode([Buffer.from("clear"), BigInt(nonce), rec]);
    const proof = crypto.createHash("sha256").update(data).digest();
    const res = await this.requestRpc("/clear/sign", {
      body: JSON.stringify({ nonce, ownership_proof: baseEncode(proof) }),
      retryDelay: 1000,
      method: "POST",
      retry: 1,
    });

    return await res.json();
  }

  /**
   * hex-mpc clears it itself (`/relay/clear`): `{ hash, sender_id }`, or `{ cleared: true }` when it was already;
   * failing that, a signature to send `clear_completed_withdrawal` with
   */
  async executeClearWithdraw(chain: number, nonce: string, receiverId: string): Promise<{ signature?: string; hash?: string; sender_id?: string; cleared?: boolean }> {
    try {
      const result = await this.relayClear(nonce);
      if (result.status === "already_cleared") return { cleared: true };
      return { hash: result.hash, sender_id: result.sender_id };
    } catch {
      return await this.clearWithdrawSign(chain, nonce, receiverId);
    }
  }

  async depositSign(chain: number, nonce: string, sender_id: string, receiver_id: string, token_id: string, amount: string, autopilot: boolean): Promise<{ signature: string }> {
    if (chain === 1111) chain = 1117;
    const body = JSON.stringify({ nonce, chain_from: chain, sender_id, receiver_id, token_id, amount, autopilot });
    const res = await this.requestRpc("/deposit/sign", { method: "POST", body, retry: 3, retryDelay: 10_000 });
    return await res.json();
  }

  /**
   * Credits the deposit: hex-mpc relays it (`/relay/deposit`: `{ hash, sender_id }`, or `{ status: "ok" }` when it was
   * credited already); failing that (a legacy receiver, a chain hex-mpc does not relay), a signature for the caller's
   * own `mt_deposit_call`.
   */
  async executeDeposit(args: {
    chain_id: number;
    nonce: string;
    sender_id: string;
    receiver_id: string;
    token_id: string;
    amount: string;
    msg: string;
    intent_account: string;
    source_tx?: string;
  }): Promise<{ signature?: string; hash?: string; sender_id?: string; status?: "ok" }> {
    if (args.chain_id === 1111) args.chain_id = 1117;
    try {
      const { chain_id, nonce, amount, token_id, receiver_id, intent_account, source_tx } = args;
      const result = await this.relayDeposit({ chain_id, nonce, amount, token_id, receiver_id, intent_account, ...(source_tx ? { source_tx } : {}) });
      if (result.status === "already_credited") return { status: "ok" };
      if (result.near_tx) return { hash: result.near_tx, sender_id: result.near_sender, signature: result.signature };
      throw new Error("hex-mpc did not credit the deposit");
    } catch {
      try {
        return await this.depositSign(args.chain_id, args.nonce, args.sender_id, args.receiver_id, args.token_id, args.amount, true);
      } catch {
        return await this.depositSign(args.chain_id, args.nonce, args.sender_id, args.receiver_id, args.token_id, args.amount, false);
      }
    }
  }
}

export default OmniApi;
