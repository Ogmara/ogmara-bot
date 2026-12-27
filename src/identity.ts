/**
 * The bot's on-network identity: its display name, and its on-chain
 * registration status.
 *
 * Both are exposed as plain async functions taking explicit arguments rather
 * than being wired into the CLI, so the web control panel (P5) can call the
 * same code instead of reimplementing it.
 */

import {
  OgmaraClient,
  WalletSigner,
  getUserRegisteredAt,
  type ScNetwork,
} from '@ogmara/sdk';
import { validateAddress } from './address.js';
import {
  KLV_PRECISION,
  KleverError,
  REGISTRATION_COST_KLV,
  addressToHex,
  buildCallData,
  getAccount,
  invokeContract,
  isActiveNode,
  readNodeFeeShareBps,
  readRegistrationFee,
  stringToHex,
} from './klever.js';
import { uploadImageBytes } from './media.js';

/** What the bot's profile should say. */
export interface ProfileSpec {
  displayName?: string | undefined;
  bio?: string | undefined;
  avatarCid?: string | undefined;
}

/** Outcome of a profile sync. */
export type ProfileResult =
  | { status: 'updated'; displayName: string | undefined }
  | { status: 'nothing-to-do' };

/**
 * Publish the bot's profile to the node.
 *
 * A signed `ProfileUpdate` envelope like any other message, so it works for
 * unregistered wallets — the spec puts `ProfileUpdate` in the unverified-wallet
 * set. It is last-write-wins, so re-running is harmless.
 */
export async function applyProfile(
  client: OgmaraClient,
  spec: ProfileSpec,
): Promise<ProfileResult> {
  const data: { display_name?: string; bio?: string; avatar_cid?: string } = {};
  if (spec.displayName !== undefined) data.display_name = spec.displayName;
  if (spec.bio !== undefined) data.bio = spec.bio;
  if (spec.avatarCid !== undefined) data.avatar_cid = spec.avatarCid;

  if (Object.keys(data).length === 0) return { status: 'nothing-to-do' };

  await client.updateProfile(data);
  return { status: 'updated', displayName: spec.displayName };
}

/**
 * Read the bot's own profile back from the node.
 *
 * Used by the control panel's Settings tab so it can show what's actually
 * set — without this, the display-name field always started blank, which
 * looked like "no name is set" even when one genuinely was, since nothing
 * ever populated the input with the current value.
 */
export async function fetchProfile(client: OgmaraClient, address: string): Promise<ProfileSpec> {
  const { user } = await client.getUserProfile(address);
  return {
    ...(user.display_name !== undefined ? { displayName: user.display_name } : {}),
    ...(user.bio !== undefined ? { bio: user.bio } : {}),
    ...(user.avatar_cid !== undefined ? { avatarCid: user.avatar_cid } : {}),
  };
}

/**
 * Largest avatar image accepted, in bytes. Avatars are small by nature; this
 * is generous headroom without inviting someone to upload something IPFS
 * has to pin at full node-upload-cap size just to be a profile picture.
 */
export const MAX_AVATAR_BYTES = 5 * 1024 * 1024;

/**
 * Upload an avatar image and set it as the bot's profile picture in one step.
 *
 * Reuses `media.ts`'s `uploadImageBytes` — the exact same magic-byte-verified,
 * allowlisted (jpeg/png/gif/webp only) upload path the RSS-image feature
 * uses — rather than a separate, looser check for panel-uploaded images. An
 * operator's own upload is more trusted than a hostile feed's, but there's
 * no reason to skip a validation that costs nothing and closes the same
 * class of "claimed image type doesn't match the actual bytes" gap either
 * way.
 */
export async function uploadAvatar(
  client: OgmaraClient,
  bytes: Uint8Array,
  mimeType: string,
  filename: string,
): Promise<{ avatarCid: string }> {
  const attachment = await uploadImageBytes(client, bytes, filename, mimeType, MAX_AVATAR_BYTES);
  await applyProfile(client, { avatarCid: attachment.cid });
  return { avatarCid: attachment.cid };
}

/** The bot's on-chain registration state and what it implies. */
export interface RegistrationStatus {
  registered: boolean;
  /** Unix seconds of registration, 0 when unregistered. */
  registeredAt: number;
  /** Balance in whole KLV. */
  balanceKlv: number;
  /** Whether the wallet holds enough KLV to register. */
  canAfford: boolean;
  /**
   * The contract's CURRENT registration fee, in whole KLV.
   *
   * Read from the chain on every check rather than held as a constant: the fee
   * is node-governance controlled and changes with no client release, so a
   * hardcoded figure goes stale silently and the only symptom is a rejected
   * transaction. `0` is a legitimate reading — it means registration is free.
   */
  registrationFeeKlv: number;
  /** Fee plus the transaction cost, i.e. what the wallet actually needs. */
  totalCostKlv: number;
}

/**
 * Read the wallet's registration state from the smart contract.
 *
 * Queried on-chain rather than via the node so the answer is authoritative
 * and does not depend on the node's chain-scanner having caught up.
 */
export async function checkRegistration(
  network: ScNetwork,
  address: string,
): Promise<RegistrationStatus> {
  const [registeredAt, account, feeRaw] = await Promise.all([
    getUserRegisteredAt(network, address),
    getAccount(network, address),
    // Queried, never assumed — see `registrationFeeKlv`.
    readRegistrationFee(network),
  ]);
  const balanceKlv = account.balance / KLV_PRECISION;
  const registrationFeeKlv = Number(feeRaw) / KLV_PRECISION;
  // The contract fee is PAID TO the contract; REGISTRATION_COST_KLV is the
  // separate Klever transaction cost. The wallet needs both, and checking only
  // one is how the panel came to report "affordable" for a transaction the
  // chain then refused.
  const totalCostKlv = registrationFeeKlv + REGISTRATION_COST_KLV;
  return {
    registered: registeredAt > 0,
    registeredAt,
    balanceKlv,
    canAfford: balanceKlv >= totalCostKlv,
    registrationFeeKlv,
    totalCostKlv,
  };
}

/**
 * Why the node cannot be credited:
 * - `node-unavailable`: it gave no usable answer: offline, or older than
 *   l2-node 0.126.0, which has no such endpoint.
 * - `no-operator`: it names no (valid) operator wallet, e.g. anchoring is off.
 * - `inactive-node`: its wallet is not a registered, unpaused node on this chain.
 * - `own-wallet`: its wallet is the bot's own, which the contract never credits.
 */
export type NoCreditReason = 'node-unavailable' | 'no-operator' | 'inactive-node' | 'own-wallet';

/** Which node a registration would credit with its share of the fee. */
export type NodeCredit =
  | { status: 'credited'; node: string }
  /** The fee or the nodes' share of it is zero, so no node loses anything. */
  | { status: 'nothing-to-share' }
  | { status: 'unavailable'; reason: NoCreditReason };

/** How long the node may take to name its operator wallet. */
const NODE_ANSWER_TIMEOUT_MS = 15_000;

/** Ask the node for its operator wallet, never waiting longer than the limit. */
async function askOperator(client: OgmaraClient): Promise<unknown> {
  // The SDK's own limit ends once the headers arrive, so a body that trickles
  // in would keep the registration waiting without end.
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      client.registrationInfo().then((info) => info.operator_address),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('timed out')), NODE_ANSWER_TIMEOUT_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Find the node wallet to credit for a registration through `client`'s node.
 *
 * The contract splits the fee with the node the user registered through, but
 * only when the call names it and only when it is an active node. In every other
 * case the whole fee goes to the treasury, without an error. So the node's
 * answer is checked against the chain here, before anything is spent.
 *
 * Throws when the CHAIN cannot be read; an unreachable NODE is a normal result.
 */
export async function resolveNodeCredit(
  network: ScNetwork,
  client: OgmaraClient,
  botAddress: string,
  feeKlv: number,
): Promise<NodeCredit> {
  if (feeKlv === 0 || (await readNodeFeeShareBps(network)) === 0n) return { status: 'nothing-to-share' };

  let operator: unknown;
  try {
    operator = await askOperator(client);
  } catch {
    return { status: 'unavailable', reason: 'node-unavailable' };
  }
  // Remote text that ends up in calldata and on the operator's terminal.
  if (typeof operator !== 'string' || validateAddress(operator, 'klv') !== undefined) {
    return { status: 'unavailable', reason: 'no-operator' };
  }
  // Compared as keys: one key can have more than one accepted spelling.
  if (addressToHex(operator) === addressToHex(botAddress)) return { status: 'unavailable', reason: 'own-wallet' };
  if (!(await isActiveNode(network, operator))) {
    return { status: 'unavailable', reason: 'inactive-node' };
  }
  return { status: 'credited', node: operator };
}

/** Outcome of a registration attempt. */
export type RegisterResult =
  | { status: 'already-registered'; registeredAt: number }
  | { status: 'insufficient-funds'; balanceKlv: number; requiredKlv: number }
  /** Nothing was spent: the node would not have received its share. */
  | { status: 'no-node-credit'; reason: NoCreditReason }
  | { status: 'registered'; txHash: string; explorerUrl: string };

/** Options for {@link registerWallet}. */
export interface RegisterOptions {
  /** The fee the operator agreed to pay, in KLV. Any other fee is refused. */
  agreedFeeKlv?: number;
  /**
   * Register even when no node can be credited, giving the node's share to the
   * treasury. Only ever set by an explicit operator choice.
   */
  allowNoCredit?: boolean;
}

/**
 * Register the bot's wallet on-chain, unlocking the higher posting tier.
 *
 * **Spends real KLV and cannot be undone**, so this checks current status and
 * affordability first and never runs implicitly — the caller is responsible
 * for obtaining explicit operator consent before calling it.
 *
 * Names the node behind `client` in the call so that it receives its share of
 * the fee, and stops before paying when it cannot be credited.
 *
 * The contract takes the wallet's public key as a hex string, which is then
 * itself hex-encoded so the VM's `@` argument decoding delivers the 64 ASCII
 * characters rather than the 32 raw bytes they represent.
 */
export async function registerWallet(
  network: ScNetwork,
  client: OgmaraClient,
  signer: WalletSigner,
  privateKey: Uint8Array,
  options: RegisterOptions = {},
): Promise<RegisterResult> {
  const status = await checkRegistration(network, signer.address);
  if (status.registered) {
    return { status: 'already-registered', registeredAt: status.registeredAt };
  }
  if (!status.canAfford) {
    return {
      status: 'insufficient-funds',
      balanceKlv: status.balanceKlv,
      requiredKlv: status.totalCostKlv,
    };
  }

  // The fee is node-governance controlled and can change between showing it and
  // paying it, so what is attached is what the contract wants NOW; a stale
  // amount would be rejected outright.
  const feeRaw = await readRegistrationFee(network);
  const feeKlv = Number(feeRaw) / KLV_PRECISION;
  if (options.agreedFeeKlv !== undefined && options.agreedFeeKlv !== feeKlv) {
    throw new KleverError(
      `the registration fee is now ${feeKlv} KLV instead of ${options.agreedFeeKlv} KLV. ` +
        'Nothing was spent; run the command again to see the new price',
    );
  }

  // Resolved here, right before paying, because the contract does not refuse a
  // node that was paused a moment ago; it silently keeps the share.
  const credit = await resolveNodeCredit(network, client, signer.address, feeKlv);
  if (credit.status === 'unavailable' && options.allowNoCredit !== true) {
    return { status: 'no-node-credit', reason: credit.reason };
  }

  const args = [stringToHex(signer.publicKeyHex)];
  // `via_node` is an optional trailing argument, encoded by its presence.
  if (credit.status === 'credited') args.push(addressToHex(credit.node));
  const data = buildCallData('register', args);
  const { txHash, explorerUrl } = await invokeContract(
    network,
    signer.address,
    privateKey,
    data,
    feeRaw,
  );
  return { status: 'registered', txHash, explorerUrl };
}
