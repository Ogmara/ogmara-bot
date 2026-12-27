/**
 * Minimal Klever transaction support — build, sign, broadcast.
 *
 * Used only for on-chain registration. The Ogmara node handles everything
 * else; this is the one operation that touches the Klever chain directly and
 * spends real funds.
 *
 * **Why the bot can do this at all.** The web client registers through
 * `window.kleverWeb` (the browser extension) because a browser never holds the
 * key. The bot holds the raw Ed25519 key already, so it signs locally — which
 * makes a headless flow simpler here than in the browser, not harder.
 *
 * The four-step flow is not obvious and is easy to get subtly wrong, so it is
 * spelled out: Klever's `/transaction/send` **builds** a transaction rather
 * than sending one, `/transaction/decode` is how you obtain the hash to sign,
 * the signature covers the hex-decoded 32-byte hash with no message prefix
 * (unlike Ogmara's message signing, which prefixes), and the signature goes
 * back as a base64 array on `Signature`.
 *
 * Ported from the verified implementation in `smart-contract/tools/lib.js`,
 * which was itself checked against l2-node's production anchoring code.
 */

import { SC_NETWORKS, addressToPubkey, type ScNetwork } from '@ogmara/sdk';
import { signAsync } from '@noble/ed25519';
import { stripControlSequences } from './terminal.js';

/**
 * Time limit for reading from the chain. Not applied to sending: giving up on
 * a broadcast that went through would report a paid transaction as failed.
 */
const READ_TIMEOUT_MS = 8_000;

/** Raised when a Klever RPC call fails in a way the operator must resolve. */
export class KleverError extends Error {
  override readonly name = 'KleverError';
}

/** Klever account state relevant to sending a transaction. */
export interface KleverAccount {
  /** Next transaction nonce. */
  nonce: number;
  /** Balance in the smallest KLV unit (6 decimals — 1 KLV = 1_000_000). */
  balance: number;
}

/** Smallest-unit divisor for KLV (6 decimals). */
export const KLV_PRECISION = 1_000_000;

/**
 * Klever's own transaction cost for a registration, in whole KLV, on top of the
 * contract's registration fee.
 *
 * 2 KLV plus bandwidth: the mainnet registrations of December 2026 paid 13.9 to
 * 14.9 KLV, so this is that with a little headroom. Used only to warn the
 * operator before they spend; the chain is authoritative on the actual charge.
 */
export const REGISTRATION_COST_KLV = 16;

/** The Klever RPC base and Ogmara KApp address for a network. */
export function kleverNetwork(network: ScNetwork): { rpc: string; sc: string } {
  const cfg = SC_NETWORKS[network];
  return { rpc: cfg.rpc.replace(/\/+$/, ''), sc: cfg.sc };
}

/** Fetch an account's nonce and balance. A missing account is nonce 0. */
export async function getAccount(network: ScNetwork, address: string): Promise<KleverAccount> {
  // The account endpoint lives on the API host, which mirrors the RPC host
  // with `node.` swapped for `api.`.
  const apiUrl = kleverNetwork(network).rpc.replace('//node.', '//api.');
  const resp = await fetch(`${apiUrl}/v1.0/address/${address}`, {
    signal: AbortSignal.timeout(READ_TIMEOUT_MS),
  });
  if (resp.status === 404) return { nonce: 0, balance: 0 };
  if (!resp.ok) {
    throw new KleverError(`Klever account lookup failed: HTTP ${resp.status}`);
  }
  const body = (await resp.json()) as { data?: { account?: { nonce?: number; balance?: number } } };
  const account = body.data?.account ?? {};
  return { nonce: account.nonce ?? 0, balance: account.balance ?? 0 };
}

/** UTF-8 bytes of a string as lowercase hex. */
export function stringToHex(value: string): string {
  return Array.from(new TextEncoder().encode(value))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

function hexToBytes(hex: string): Uint8Array {
  const clean = hex.startsWith('0x') ? hex.slice(2) : hex;
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function bytesToBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64');
}

/** A `klv1…` address as the 32-byte hex argument a contract call expects. */
export function addressToHex(address: string): string {
  return Buffer.from(addressToPubkey(address)).toString('hex');
}

/** Encode `functionName@hexArg…` as the base64 call-data Klever expects. */
export function buildCallData(functionName: string, hexArgs: readonly string[]): string {
  return bytesToBase64(new TextEncoder().encode([functionName, ...hexArgs].join('@')));
}

/** Result of a successful broadcast. */
export interface BroadcastResult {
  txHash: string;
  explorerUrl: string;
}

/**
 * Build, sign and broadcast a smart-contract invocation.
 *
 * @param network   Which Klever chain.
 * @param address   The bot's `klv1…` address.
 * @param privateKey Raw 32-byte Ed25519 private key.
 * @param dataB64   Base64 call data from {@link buildCallData}.
 * @param callValue KLV to send WITH the call, in raw units (1 KLV = 10^6).
 *                  Omit or pass 0n for a non-payable endpoint.
 *
 * `callValue` is not optional decoration: a `#[payable]` endpoint that requires
 * a fee rejects the whole build when nothing is attached, and Klever reports
 * that as an HTTP 400 at BUILD time rather than a failure on chain.
 */
export async function invokeContract(
  network: ScNetwork,
  address: string,
  privateKey: Uint8Array,
  dataB64: string,
  callValue: bigint = 0n,
): Promise<BroadcastResult> {
  const net = kleverNetwork(network);
  const { nonce } = await getAccount(network, address);

  const contract = {
    scType: 0, // InvokeContract
    address: net.sc,
    // Keyed by KDA ticker, raw units. An empty object means "send nothing",
    // which is correct for a non-payable endpoint and fatal for a payable one.
    callValue: callValue > 0n ? { KLV: Number(callValue) } : {},
  };

  // Step 1 — BUILD. Despite the name, /transaction/send does not send: it
  // returns an unsigned transaction for us to sign.
  const built = await postJson(`${net.rpc}/transaction/send`, {
    type: 63, // SmartContract
    sender: address,
    nonce,
    permID: 0,
    data: [dataB64],
    contract,
    contracts: [contract],
    kdaFee: '',
  });

  const rawTx = (built as { data?: { result?: unknown } }).data?.result;
  if (rawTx === undefined || rawTx === null) {
    throw new KleverError(`Klever did not return a built transaction: ${JSON.stringify(built)}`);
  }
  // A Klever quirk: the response can carry BOTH `data.result` and `error` —
  // e.g. "nil address in GetExistingAccount" for a brand-new account that has
  // never transacted. The build is still valid, so proceed on the presence of
  // a result rather than the absence of an error.

  // Step 2 — DECODE, purely to obtain the hash that must be signed.
  const decoded = await postJson(`${net.rpc}/transaction/decode`, rawTx);
  const hash = (decoded as { data?: { tx?: { hash?: string } } }).data?.tx?.hash;
  if (hash === undefined || hash.length === 0) {
    throw new KleverError(`Klever did not return a transaction hash: ${JSON.stringify(decoded)}`);
  }

  // Step 3 — SIGN the hex-decoded 32-byte hash directly. Note this is NOT the
  // Ogmara message-signing format, which prepends a prefix and Keccak-hashes;
  // a transaction signature covers the raw hash bytes with no prefix.
  const signature = await signAsync(hexToBytes(hash), privateKey);

  // Step 4 — BROADCAST with the signature attached as a base64 array.
  const signedTx = { ...(rawTx as Record<string, unknown>), Signature: [bytesToBase64(signature)] };
  const result = await postJson(`${net.rpc}/transaction/broadcast`, { tx: signedTx });
  const error = (result as { error?: string }).error;
  if (error !== undefined && error.length > 0) {
    throw new KleverError(`Klever rejected the transaction: ${printable(error)}`);
  }

  const explorerHost =
    network === 'mainnet' ? 'https://kleverscan.org' : 'https://testnet.kleverscan.org';
  return { txHash: hash, explorerUrl: `${explorerHost}/transaction/${hash}` };
}

/**
 * Whether the contract would credit `address` as the node a user registered
 * through: registered as a node, and not paused.
 *
 * Mirrors the contract's own rule (`is_creditable_node`). The contract does not
 * refuse a node that fails it; it silently keeps that node's share, so the only
 * chance to notice is before paying. Throws when the chain cannot be read.
 */
export async function isActiveNode(network: ScNetwork, address: string): Promise<boolean> {
  const arg = addressToHex(address);
  const [registered, paused] = await Promise.all([
    queryBool(network, 'isNodeRegistered', arg),
    queryBool(network, 'isNodePaused', arg),
  ]);
  return registered && !paused;
}

/** Read a boolean contract view that takes one argument. */
async function queryBool(network: ScNetwork, funcName: string, arg: string): Promise<boolean> {
  // The VM encodes `true` as a single 0x01 byte and `false` as nothing.
  const bytes = await queryView(network, funcName, [arg]);
  if (bytes.length === 0) return false;
  if (bytes.length === 1 && bytes[0] === 1) return true;
  throw new KleverError(`Klever contract query ${funcName} failed: not a yes/no answer`);
}

/** The contract's current registration fee in raw KLV units. */
export async function readRegistrationFee(network: ScNetwork): Promise<bigint> {
  return queryUint(network, 'getRegistrationFee');
}

/** The registering node's share of that fee, in basis points (5000 = 50%). */
export async function readNodeFeeShareBps(network: ScNetwork): Promise<bigint> {
  return queryUint(network, 'getNodeFeeShareBps');
}

/** Read an unsigned number: big-endian bytes, with zero as nothing. */
async function queryUint(network: ScNetwork, funcName: string): Promise<bigint> {
  const bytes = await queryView(network, funcName, []);
  return bytes.length === 0 ? 0n : BigInt(`0x${bytes.toString('hex')}`);
}

/**
 * Read a contract view, failing on every error and every malformed answer.
 *
 * The SDK's own readers answer 0 when the contract rejects a call. Before a
 * payment that is dangerous: "fee 0" or "share 0" would read as a fact and the
 * bot would pay without crediting the node. A real zero or `false` arrives as
 * `returnCode: "Ok"` with one EMPTY string, so anything less is not an answer.
 */
async function queryView(network: ScNetwork, funcName: string, args: string[]): Promise<Buffer> {
  const net = kleverNetwork(network);
  const body = (await postJson(
    `${net.rpc}/vm/query`,
    { scAddress: net.sc, funcName, args },
    READ_TIMEOUT_MS,
  )) as {
    error?: unknown;
    data?: { data?: { returnCode?: unknown; returnMessage?: unknown; returnData?: unknown } | null };
  } | null;
  const answer = body?.data?.data;
  const value = Array.isArray(answer?.returnData) ? (answer.returnData[0] as unknown) : undefined;
  const bytes = typeof value === 'string' ? Buffer.from(value, 'base64') : undefined;
  if (
    body?.error ||
    answer?.returnCode !== 'Ok' ||
    bytes === undefined ||
    // `Buffer.from` skips invalid characters instead of failing.
    bytes.toString('base64') !== value
  ) {
    const why = String(
      body?.error || answer?.returnMessage || (answer?.returnCode !== 'Ok' && answer?.returnCode) || 'malformed answer',
    );
    throw new KleverError(
      `Klever contract query ${funcName} failed: ${printable(why)}`,
    );
  }
  return bytes;
}

/** RPC text for an error message: it ends up on the operator's terminal. */
function printable(text: unknown): string {
  return stripControlSequences(String(text)).slice(0, 400);
}

async function postJson(url: string, body: unknown, timeoutMs?: number): Promise<unknown> {
  const resp = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
    ...(timeoutMs !== undefined ? { signal: AbortSignal.timeout(timeoutMs) } : {}),
  });
  if (!resp.ok) {
    // The BODY is the diagnosis, not the status code. Klever answers a rejected
    // build with 400 and an `error` field naming the reason — e.g.
    // "VMUserError - (Insufficient registration fee)" — and discarding it left
    // the operator with "returned HTTP 400" and nothing to act on.
    let detail = '';
    try {
      const text = await resp.text();
      const parsed: unknown = JSON.parse(text);
      const err = (parsed as { error?: unknown }).error;
      detail = typeof err === 'string' && err.length > 0 ? err : text.slice(0, 400);
    } catch {
      // Body unreadable or not JSON; the status alone will have to do.
    }
    throw new KleverError(
      `Klever RPC ${url} returned HTTP ${resp.status}${detail === '' ? '' : `: ${printable(detail)}`}`,
    );
  }
  return resp.json();
}
