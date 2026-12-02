import {
  createPublicClient,
  createWalletClient,
  custom,
  erc20Abi,
  fallback,
  http,
  keccak256,
  parseTransaction,
  recoverTransactionAddress,
  type Address,
  type Hash,
  type Hex,
} from "viem";
import { chain, PUBLIC_RPCS, RPC, RPCS, sources, type Tx } from "./config";
import { currentAccount, notePending, pendingSend, sessionVersion } from "./storage";
import { txCheck } from "./validation";
import { walletFromPrivateKey } from "./crypto";
import { checkClaimTx } from "../../public/tera/core/claim-links.js";
import { calculateGasTierFee } from "./gasspeed";
import {
  balanceChanges as changesCore,
  networkSpeed as speedCore,
  revert as revertCore,
  rpcRotation,
  stuck as stuckCore,
} from "./core";

/**
 * A refusal in words when the error carries a token's error code
 * (core/revert.js); otherwise the error as it was. viem alone says "unknown
 * reason" for most tokens' codes, USDG's empty-wallet InsufficientFunds() among them.
 */
function readable(error: unknown) {
  const said = revertCore.explainRevert(error);
  return said ? new Error(said) : error;
}
// retryCount: 0 stays on the wallet transport used for sending a
// transaction (below) — retrying a broadcast is a real idempotency risk.
// Reading a balance has no such risk, and no retries here means a single
// transient network blip fails the whole refresh outright, which reads to
// an owner as "the transfer I received isn't showing up."
//
// Two clients. `client` is for reading — balances, history, tokens, NFTs — and
// spreads those reads across several independent nodes, so no single
// operator sees the whole pattern of this wallet's use (core/rpc-rotation.js;
// Settings → Privacy & data turns it off). `txClient` is for sending and
// everything a send depends on: the nonce, the simulation, the fees, the
// broadcast and its receipt all come from the network's own node, because a
// lagging node's nonce or a missing receipt is how a transaction goes wrong.
const txClient = createPublicClient({
  chain,
  transport: fallback(
    RPCS.map((url) => http(url, { timeout: 20000, retryCount: 2 })),
  ),
});
let rotating = true;
/** Turns read rotation on or off; off sends every read to the network's own node first. */
export function setRotation(on: boolean) {
  rotating = on;
}
const readNodes = rpcRotation
  .nodeList(RPC, PUBLIC_RPCS)
  .map((url: string) => http(url, { timeout: 15000, retryCount: 0 })({ chain, retryCount: 0 }));
const rotation = rpcRotation.createRotation(readNodes.length);
export const client = createPublicClient({
  chain,
  transport: custom(
    {
      async request({ method, params }: { method: string; params?: unknown }) {
        let last: unknown;
        for (const index of rotation.next(method, rotating)) {
          try {
            return await readNodes[index].request({ method, params } as never);
          } catch (error) {
            last = error;
            // A node that answered — even "reverted" — has given the answer.
            if (!rpcRotation.isNodeFault(error)) throw error;
          }
        }
        throw last;
      },
    },
    { retryCount: 1 },
  ),
});
export async function balances(
  address: Address,
  tokens: Array<{ symbol: string; address: string }> = sources,
) {
  if ((await client.getChainId()) !== chain.id) throw new Error("RPC network mismatch.");
  const values = await Promise.allSettled(
    tokens.map(async (token) => {
      if (token.address === "0x0000000000000000000000000000000000000000")
        return [token.symbol, (await client.getBalance({ address })).toString()] as const;
      return [
        token.symbol,
        (
          await client.readContract({
            address: token.address as Address,
            abi: erc20Abi,
            functionName: "balanceOf",
            args: [address],
          })
        ).toString(),
      ] as const;
    }),
  );
  // A paused or non-standard RWA contract must not blank the entire wallet.
  // Keep successful ETH/USDG reads and surface unavailable token balances as zero.
  return Object.fromEntries(
    values.map((result, index) =>
      result.status === "fulfilled" ? result.value : [tokens[index].symbol, "0"],
    ),
  ) as Record<string, string>;
}
let sending = false;
export async function execute(
  steps: Tx[],
  verify: () => void,
  record: (row: any) => Promise<void>,
  claimKey?: Hex,
  gasSpeed: "eco" | "standard" | "fast" = "standard",
) {
  if (sending) throw new Error("A transaction is already in progress.");
  const version = sessionVersion();
  const owner = currentAccount().address;
  const gift = claimKey ? walletFromPrivateKey(claimKey) : null;
  const sender = gift?.address ?? owner;
  sending = true;
  const active = () => {
    // Android can briefly report background while a native surface has focus.
    // The vault session and selected account determine whether the wallet is
    // actually still available to sign. A real lock increments its version.
    if (version !== sessionVersion() || currentAccount().address !== owner)
      throw new Error("Wallet locked. Review again. / 钱包已锁定，请重新审核。");
    verify();
    // A bearer key can only sweep native ETH to the wallet being reviewed.
    // It never grants a second account an arbitrary transaction signing path.
    if (gift) checkClaimTx(steps, owner);
  };
  // The chain cannot change between two steps of the same transaction, so it
  // is read once here instead of once per step. It is read again after any
  // wait for a receipt, because that wait is the only point where enough time
  // passes for the answer to have become stale.
  const checkChain = async () => {
    if ((await txClient.getChainId()) !== chain.id) throw new Error("RPC network mismatch.");
  };
  // One wallet client for the whole run. Building one per step threw away the
  // chain id viem had already cached on it and paid for it again every step.
  const wallet = createWalletClient({
    chain,
    transport: http(RPC, { timeout: 20000, retryCount: 0 }),
  });
  try {
    await checkChain();
    for (let index = 0; index < steps.length; index++) {
      active();
      const tx = steps[index];
      txCheck(tx);
      // The code read and the simulation do not depend on each other, so they
      // go out together rather than one after the other. They are still judged
      // in the original order, so a missing contract is still reported as a
      // missing contract rather than as whatever the simulation said about it.
      const [code, simulated] = await Promise.allSettled([
        tx.data !== "0x" ? txClient.getCode({ address: tx.to }) : Promise.resolve(undefined),
        txClient.call({
          account: sender,
          to: tx.to,
          data: tx.data,
          value: BigInt(tx.value),
        }),
      ]);
      if (tx.data !== "0x") {
        if (code.status === "rejected") throw code.reason;
        if (!code.value) throw new Error("Contract unavailable. / 合约不可用。");
      }
      if (simulated.status === "rejected") throw readable(simulated.reason);
      const simulation = simulated.value;
      if (
        (tx.data.startsWith("0xa9059cbb") || tx.data.startsWith("0x095ea7b3")) &&
        simulation.data &&
        simulation.data !== "0x" &&
        BigInt(simulation.data) !== 1n
      )
        throw new Error("Token rejected this transaction. / 代币拒绝了该交易。");
      // The nonce, the gas estimate and the fees do not depend on each other,
      // so they are read together and handed to viem rather than left for it
      // to collect one at a time. They are still read fresh on every step:
      // fees move while a step waits to confirm, and a fee carried over from
      // the step before is how a transaction gets stuck.
      const [nonce, gas, fees, block] = await Promise.all([
        txClient.getTransactionCount({ address: sender, blockTag: "pending" }),
        txClient
          .estimateGas({
            account: sender,
            to: tx.to,
            data: tx.data,
            value: BigInt(tx.value),
          })
          .catch((error) => {
            throw readable(error);
          }),
        txClient.estimateFeesPerGas(),
        txClient.getBlock().catch(() => null),
      ]);
      if (gift && nonce !== await txClient.getTransactionCount({ address: sender, blockTag: "latest" }))
        throw new Error("This link has a pending transaction. Check Activity before trying again.");
      // The Review sheet's Eco/Standard/Fast picker used to only change what
      // the preview showed -- the signed transaction always used the plain
      // network estimate regardless of which tier was selected. Scaling the
      // real base and priority fee by the chosen tier here is what makes the
      // picker actually do what it says.
      const baseFeeWei = block?.baseFeePerGas ?? fees.maxFeePerGas - fees.maxPriorityFeePerGas;
      const tierFee = calculateGasTierFee(gasSpeed, {
        baseFeeWei,
        priorityFeeWei: fees.maxPriorityFeePerGas,
        gasLimit: gas,
      });
      const request = await wallet.prepareTransactionRequest({
        account: sender,
        to: tx.to,
        data: tx.data,
        value: BigInt(tx.value),
        type: "eip1559",
        nonce,
        gas,
        maxFeePerGas: tierFee.maxFeePerGas,
        maxPriorityFeePerGas: tierFee.maxPriorityFeePerGas,
      });
      if (request.gas * request.maxFeePerGas > 1000000000000000n)
        throw new Error(
          "Network fee exceeds the reviewed 0.001 ETH per-step limit. / 网络手续费超过每步 0.001 ETH 的限额。",
        );
      active();
      const serialized = await (gift ?? currentAccount()).signTransaction({
        type: "eip1559",
        chainId: chain.id,
        nonce: request.nonce,
        to: tx.to,
        data: tx.data,
        value: BigInt(tx.value),
        gas: request.gas,
        maxFeePerGas: request.maxFeePerGas,
        maxPriorityFeePerGas: request.maxPriorityFeePerGas,
      });
      active();
      const hash = keccak256(serialized);
      const createdAt = Date.now();
      // Persist the deterministic hash BEFORE broadcasting. Never blindly retry
      // after a timeout: a node may have accepted the signed transaction.
      //
      // Only the hash waits here. It goes to its own small sealed file, so the
      // guarantee costs a few hundred bytes instead of re-encrypting the whole
      // wallet, which used to put every past transaction between the owner and
      // this one. The full history row is written once the bytes are gone.
      await notePending({
        hash,
        owner,
        step: index + 1,
        totalSteps: steps.length,
        createdAt,
        nonce: request.nonce,
        raw: serialized,
      });
      // The row the owner actually sees. It is started here rather than after
      // the broadcast, so the transaction still appears the moment it is
      // signed — but it is not waited on, because its write is the expensive
      // one and the hash it protects is already safe above. If it fails, the
      // pending file still has the hash and loadData puts the row back.
      void record({
        hash,
        status: "broadcasting",
        step: index + 1,
        totalSteps: steps.length,
        createdAt,
        nonce: request.nonce,
        from: sender,
        ...(gift ? { direction: "receive" } : {}),
      }).catch(() => {});
      active();
      await txClient.sendRawTransaction({ serializedTransaction: serialized });
      await record({
        hash,
        status: "pending",
        step: index + 1,
        totalSteps: steps.length,
        createdAt,
        nonce: request.nonce,
        from: sender,
        ...(gift ? { direction: "receive" } : {}),
      });
      if (index < steps.length - 1) {
        const receipt = await txClient.waitForTransactionReceipt({ hash, timeout: 90000 });
        if (receipt.status !== "success")
          throw new Error(
            `Step ${index + 1} of ${steps.length} was refused on-chain, so the rest weren't sent. / 第 ${index + 1} 步（共 ${steps.length} 步）在链上被拒绝，其余未发送。`,
          );
        active();
        // Minutes may have passed here, so the network is worth checking again
        // before the next step is signed against it.
        await checkChain();
      }
    }
  } finally {
    sending = false;
  }
}
/**
 * What every step of a review does to this wallet's balances, from the
 * network's own simulation of them in order (eth_simulateV1 with transfer
 * tracing; core/balance-changes.js reads it). Tokens the wallet doesn't know
 * are named by their own contract, read here, and marked unknown.
 * Throws when the node can't simulate, so the review can say so.
 */
export async function simulateChanges(
  steps: Tx[],
  owner: Address,
  known: Record<string, { symbol: string; decimals: number; known?: boolean }>,
  prices: Record<string, number>,
  sender: Address = owner,
) {
  const result = (await txClient.request({
    method: "eth_simulateV1" as never,
    params: [
      {
        blockStateCalls: [
          {
            calls: steps.map((tx) => ({
              from: sender,
              to: tx.to,
              data: tx.data,
              value: `0x${BigInt(tx.value).toString(16)}`,
            })),
          },
        ],
        traceTransfers: true,
        validation: false,
      },
      "latest",
    ] as never,
  })) as any;
  const changes = changesCore.changesFrom(result?.[0]?.calls, owner);
  if (!changes.ok) return { changes, shown: null };
  const names = { ...known };
  const missing = [
    ...new Set([...(changes.tokens ?? []).map((c) => c.token),
      ...(changes.nfts ?? []).map((n) => n.token),
      ...(changes.approvals ?? []).map((a) => a.token),
    ]),
  ].filter((token) => !names[token] && token !== changesCore.NATIVE);
  await Promise.all(
    missing.map(async (token) => {
      const [symbol, decimals] = await Promise.all([
        txClient.readContract({ address: token as Address, abi: erc20Abi, functionName: "symbol" }).catch(() => ""),
        txClient.readContract({ address: token as Address, abi: erc20Abi, functionName: "decimals" }).catch(() => 0),
      ]);
      if (symbol) names[token] = { symbol: String(symbol).slice(0, 16), decimals: Number(decimals) || 0, known: false };
    }),
  );
  return { changes, shown: changesCore.describe(changes, { known: names, prices }) };
}

/** A receipt's verdict, or null when there isn't one yet. */
async function receiptOf(hash: Hash) {
  try {
    return (await txClient.getTransactionReceipt({ hash })).status;
  } catch {
    return null;
  }
}

/**
 * What the chain says about a transaction that hasn't confirmed, read from
 * the network's own node (core/stuck.js decides what it means).
 */
export async function inspectStuck(hash: Hash, nonce: number | null, from: Address) {
  const [receipt, known, used] = await Promise.all([
    receiptOf(hash),
    txClient
      .getTransaction({ hash })
      .then(() => true)
      .catch(() => false),
    txClient.getTransactionCount({ address: from, blockTag: "latest" }).catch(() => null),
  ]);
  return stuckCore.classify({ receipt, known, nonce, used });
}

/** Where a cancel stands, from both receipts. */
export async function inspectCancel(original: Hash, cancel: Hash) {
  const [a, b] = await Promise.all([receiptOf(original), receiptOf(cancel)]);
  return stuckCore.cancelState({ original: a, cancel: b });
}

/**
 * Sign one transaction into a given slot with today's fees and broadcast it,
 * under the same checks a normal send has: the network, the simulation, the
 * fee cap, and the hash saved before the bytes leave.
 */
async function signIntoSlot(
  tx: { to: Address; data: `0x${string}`; value: bigint },
  nonce: number,
  owner: Address,
) {
  const version = sessionVersion();
  const active = () => {
    if (version !== sessionVersion() || currentAccount().address !== owner)
      throw new Error("Wallet locked. Try again. / 钱包已锁定，请重试。");
  };
  if ((await txClient.getChainId()) !== chain.id) throw new Error("RPC network mismatch.");
  await txClient.call({ account: owner, ...tx }).catch((error) => {
    throw readable(error);
  });
  const [gas, fees] = await Promise.all([
    txClient.estimateGas({ account: owner, ...tx }).catch((error) => {
      throw readable(error);
    }),
    txClient.estimateFeesPerGas(),
  ]);
  if (gas * fees.maxFeePerGas > 1000000000000000n)
    throw new Error(
      "Network fee exceeds the reviewed 0.001 ETH per-step limit. / 网络手续费超过每步 0.001 ETH 的限额。",
    );
  active();
  const serialized = await currentAccount().signTransaction({
    type: "eip1559",
    chainId: chain.id,
    nonce,
    ...tx,
    gas,
    maxFeePerGas: fees.maxFeePerGas,
    maxPriorityFeePerGas: fees.maxPriorityFeePerGas,
  });
  active();
  const hash = keccak256(serialized);
  await notePending({ hash, owner, step: 1, totalSteps: 1, createdAt: Date.now(), nonce, raw: serialized });
  await txClient.sendRawTransaction({ serializedTransaction: serialized });
  return hash;
}

/** The signed transaction behind a hash, checked to be this wallet's, or an error. */
async function ownSigned(hash: Hash) {
  const saved = await pendingSend(hash);
  if (!saved?.raw || !Number.isInteger(saved.nonce))
    throw new Error(
      "Tera doesn't have this transaction's signed copy any more (it keeps it for a day), so it can't be retried safely. / 已无该交易的签名副本，无法安全重试。",
    );
  const owner = currentAccount().address;
  const from = await recoverTransactionAddress({ serializedTransaction: saved.raw as never });
  if (from.toLowerCase() !== owner.toLowerCase())
    throw new Error("This transaction belongs to another account. Switch to it first. / 此交易属于另一个账户，请先切换。");
  return { raw: saved.raw as `0x${string}`, nonce: saved.nonce as number, owner };
}

/**
 * Send a transaction that never reached the network again, in its own slot.
 * The signed bytes go first, unchanged; if the network now wants a higher
 * fee, the same payment is signed again into the same slot. Either way only
 * one of them can ever land. Returns the hash that went out.
 */
export async function sendAgain(hash: Hash) {
  if (sending) throw new Error("A transaction is already in progress.");
  sending = true;
  try {
    const { raw, nonce, owner } = await ownSigned(hash);
    if ((await txClient.getChainId()) !== chain.id) throw new Error("RPC network mismatch.");
    try {
      await txClient.sendRawTransaction({ serializedTransaction: raw });
      return hash;
    } catch (error) {
      // Already there after all: nothing to do but wait for it.
      if (/already known|known transaction|already imported/i.test(String((error as any)?.message ?? error)))
        return hash;
      if (!/fee|underpriced|base fee/i.test(String((error as any)?.message ?? error))) throw readable(error);
    }
    const tx = parseTransaction(raw);
    if (!tx.to) throw new Error("Contract deployments can't be sent again here.");
    return await signIntoSlot(
      { to: tx.to, data: (tx.data ?? "0x") as `0x${string}`, value: tx.value ?? 0n },
      nonce,
      owner,
    );
  } finally {
    sending = false;
  }
}

/**
 * Cancel a transaction that hasn't landed: 0 ETH to yourself in its slot,
 * so the original can never go through afterwards. Returns the cancel's hash.
 */
export async function cancelPending(hash: Hash) {
  if (sending) throw new Error("A transaction is already in progress.");
  sending = true;
  try {
    const { nonce, owner } = await ownSigned(hash);
    return await signIntoSlot({ to: owner, data: "0x", value: 0n }, nonce, owner);
  } finally {
    sending = false;
  }
}

export async function transactionStatus(hash: Hash) {
  try {
    return (await txClient.getTransactionReceipt({ hash })).status === "success"
      ? "confirmed"
      : "reverted";
  } catch {
    return "pending";
  }
}

/**
 * One reading of the network for the speed label: the newest block, timed,
 * one SAMPLE_BLOCKS older for the average block time, and the gas price.
 * A failure reads as offline rather than throwing.
 */
export async function probeNetwork() {
  try {
    const started = Date.now();
    const newest = await client.getBlock({ blockTag: "latest" });
    const latencyMs = Date.now() - started;
    const back = BigInt(speedCore.SAMPLE_BLOCKS);
    const [older, gasPriceWei] = await Promise.all([
      client
        .getBlock({ blockNumber: newest.number > back ? newest.number - back : 0n })
        .catch(() => null),
      client.getGasPrice().catch(() => null),
    ]);
    return speedCore.reading({ newest, older, latencyMs, gasPriceWei });
  } catch {
    return speedCore.offline();
  }
}

/** Where and when a transaction landed, and what it paid, or null while it has not. */
export async function confirmation(hash: Hash) {
  try {
    const receipt = await txClient.getTransactionReceipt({ hash });
    const block = await txClient.getBlock({ blockNumber: receipt.blockNumber });
    return {
      block: Number(receipt.blockNumber),
      timestamp: Number(block.timestamp),
      feeWei: receipt.gasUsed * (receipt.effectiveGasPrice ?? 0n),
      ok: receipt.status === "success",
    };
  } catch {
    return null;
  }
}
