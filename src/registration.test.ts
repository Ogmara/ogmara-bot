/**
 * Registration through the real `registerWallet`, with only the network faked:
 * what counts is the call data that would be signed and what is NOT sent when
 * the node cannot be credited.
 */
import { WalletSigner } from '@ogmara/sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { registerWallet, resolveNodeCredit } from './identity.js';
import { addressToHex, readRegistrationFee, stringToHex } from './klever.js';

const KEY = new Uint8Array(32).fill(7);
const NODE = 'klv102w095hdnve0rlgrzl8030y3xrqawdpu459jffnyx7z7t7jkp5cs0gupjd';
const FEE = 500_000_000;

interface Chain {
  fee?: number;
  shareBps?: number;
  nodeRegistered?: boolean;
  nodePaused?: boolean;
  /** Contract view that answers with an error. */
  failingView?: string;
  /** Contract view that the contract itself rejects. */
  rejectedView?: string;
  /** Contract view that answers with this instead of a proper result. */
  malformed?: { view: string; answer: unknown };
  balance?: number;
}

function numberToBase64(n: number): string {
  const hex = n === 0 ? '' : n.toString(16);
  return Buffer.from(hex.length % 2 === 1 ? `0${hex}` : hex, 'hex').toString('base64');
}

/** Fake Klever; returns the bodies of all transaction builds and the views asked. */
function fakeChain(chain: Chain = {}): { builds: any[]; broadcasts: any[]; views: any[] } {
  const seen = { builds: [] as any[], broadcasts: [] as any[], views: [] as any[] };
  const reply = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
  vi.stubGlobal('fetch', async (input: unknown, init?: { body?: string }) => {
    const url = String(input);
    const body = init?.body === undefined ? undefined : JSON.parse(init.body);
    if (url.includes('/v1.0/address/')) {
      return reply({ data: { account: { nonce: 0, balance: chain.balance ?? 1_000_000_000 } } });
    }
    if (url.endsWith('/vm/query')) {
      seen.views.push(body);
      if (body.funcName === chain.failingView) return reply({ error: 'rpc down' });
      if (body.funcName === chain.rejectedView) {
        return reply({ data: { data: { returnCode: 'ExecutionFailed', returnMessage: 'out of gas' } } });
      }
      if (chain.malformed?.view === body.funcName) return reply(chain.malformed?.answer);
      const answers: Record<string, string> = {
        getRegistrationFee: numberToBase64(chain.fee ?? FEE),
        getNodeFeeShareBps: numberToBase64(chain.shareBps ?? 5000),
        getUserRegisteredAt: '',
        isNodeRegistered: (chain.nodeRegistered ?? true) ? 'AQ==' : '',
        isNodePaused: chain.nodePaused === true ? 'AQ==' : '',
      };
      return reply({ data: { data: { returnCode: 'Ok', returnData: [answers[body.funcName]] } } });
    }
    if (url.endsWith('/transaction/send')) {
      seen.builds.push(body);
      return reply({ data: { result: { RawData: {} } } });
    }
    if (url.endsWith('/transaction/decode')) return reply({ data: { tx: { hash: 'ab'.repeat(32) } } });
    if (url.endsWith('/transaction/broadcast')) {
      seen.broadcasts.push(body);
      return reply({ data: {} });
    }
    throw new Error(`unexpected request: ${url}`);
  });
  return seen;
}

function nodeNaming(operator: unknown): any {
  return { registrationInfo: async () => ({ operator_address: operator }) };
}

const callOf = (build: any): string[] => Buffer.from(build.data[0], 'base64').toString().split('@');

afterEach(() => vi.unstubAllGlobals());

describe('registerWallet', () => {
  it('names the node in the call, so it receives its share', async () => {
    const chain = fakeChain();
    const signer = await WalletSigner.fromPrivateKey(KEY);
    const result = await registerWallet('mainnet', nodeNaming(NODE), signer, KEY);
    expect(result.status).toBe('registered');
    expect(callOf(chain.builds[0])).toEqual(['register', stringToHex(signer.publicKeyHex), addressToHex(NODE)]);
    expect(addressToHex(NODE)).toMatch(/^[0-9a-f]{64}$/);
    expect(chain.builds[0].contract.callValue).toEqual({ KLV: FEE });
    // Asked about the node itself, not about some other address.
    const asked = chain.views.filter((v) => v.funcName.startsWith('isNode'));
    expect(asked.map((v) => v.args)).toEqual([[addressToHex(NODE)], [addressToHex(NODE)]]);
  });

  it.each([
    ['node-unavailable', { registrationInfo: async () => { throw new Error('offline'); } }, {}],
    ['node-unavailable', { registrationInfo: async () => null }, {}],
    ['no-operator', nodeNaming(null), {}],
    ['no-operator', nodeNaming(undefined), {}],
    ['no-operator', nodeNaming(42), {}],
    ['no-operator', nodeNaming(NODE.slice(0, -1) + 'q'), {}],
    ['inactive-node', nodeNaming(NODE), { nodeRegistered: false }],
    ['inactive-node', nodeNaming(NODE), { nodePaused: true }],
  ])('spends nothing when no node can be credited: %s', async (reason, client, state) => {
    const chain = fakeChain(state);
    const signer = await WalletSigner.fromPrivateKey(KEY);
    expect(await registerWallet('mainnet', client as any, signer, KEY)).toEqual({
      status: 'no-node-credit',
      reason,
    });
    expect(chain.builds).toEqual([]);
    expect(chain.broadcasts).toEqual([]);
  });

  it("spends nothing when the node runs on the bot's own wallet", async () => {
    const chain = fakeChain();
    const signer = await WalletSigner.fromPrivateKey(KEY);
    expect(await registerWallet('mainnet', nodeNaming(signer.address), signer, KEY)).toEqual({
      status: 'no-node-credit',
      reason: 'own-wallet',
    });
    expect(chain.builds).toEqual([]);
  });

  it('registers without a node only when that was chosen', async () => {
    const chain = fakeChain();
    const signer = await WalletSigner.fromPrivateKey(KEY);
    const result = await registerWallet('mainnet', nodeNaming(null), signer, KEY, { allowNoCredit: true });
    expect(result.status).toBe('registered');
    expect(callOf(chain.builds[0])).toEqual(['register', stringToHex(signer.publicKeyHex)]);
  });

  it.each([
    'getRegistrationFee',
    'getNodeFeeShareBps',
    'isNodeRegistered',
    'isNodePaused',
  ])('spends nothing when the contract rejects %s, instead of reading it as zero', async (view) => {
    const chain = fakeChain({ rejectedView: view });
    const signer = await WalletSigner.fromPrivateKey(KEY);
    await expect(registerWallet('mainnet', nodeNaming(NODE), signer, KEY)).rejects.toThrow(view);
    expect(chain.builds).toEqual([]);
  });

  const MALFORMED: unknown[] = [
    null,
    {},
    { data: { data: {} } },
    { data: { data: { returnData: [''] } } },
    { data: { data: { returnCode: 'Ok', returnData: null } } },
    { data: { data: { returnCode: 'Ok', returnData: [] } } },
    { data: { data: { returnCode: 'Ok', returnData: [null] } } },
    { data: { data: { returnCode: 'Ok', returnData: ['!!!'] } } },
  ];
  it.each(
    ['getRegistrationFee', 'getNodeFeeShareBps', 'isNodeRegistered', 'isNodePaused'].flatMap((view) =>
      MALFORMED.map((answer) => [view, JSON.stringify(answer), answer] as const),
    ),
  )('spends nothing when %s gets the malformed answer %s', async (view, _text, answer) => {
    const chain = fakeChain({ malformed: { view, answer } });
    const signer = await WalletSigner.fromPrivateKey(KEY);
    await expect(registerWallet('mainnet', nodeNaming(NODE), signer, KEY)).rejects.toThrow(view);
    expect(chain.builds).toEqual([]);
  });

  it('gives up on a node that never finishes its answer', async () => {
    const chain = fakeChain();
    const signer = await WalletSigner.fromPrivateKey(KEY);
    vi.useFakeTimers();
    try {
      const silent: any = { registrationInfo: () => new Promise(() => {}) };
      const pending = registerWallet('mainnet', silent, signer, KEY);
      await vi.advanceTimersByTimeAsync(20_000);
      expect(await pending).toEqual({ status: 'no-node-credit', reason: 'node-unavailable' });
    } finally {
      vi.useRealTimers();
    }
    expect(chain.builds).toEqual([]);
  });

  it('limits how long it waits for the chain, but not for sending the payment', async () => {
    fakeChain();
    const faked = globalThis.fetch;
    const limited: string[] = [];
    const unlimited: string[] = [];
    vi.stubGlobal('fetch', (input: any, init?: any) => {
      (init?.signal === undefined ? unlimited : limited).push(String(input).replace(/^.*klever\.org/, ''));
      return faked(input, init);
    });
    const signer = await WalletSigner.fromPrivateKey(KEY);
    await registerWallet('mainnet', nodeNaming(NODE), signer, KEY);
    expect(unlimited).toEqual(['/transaction/send', '/transaction/decode', '/transaction/broadcast']);
    expect(limited).toContain('/vm/query');
  });

  it('spends nothing when the fee is no longer the one agreed to', async () => {
    const chain = fakeChain();
    const signer = await WalletSigner.fromPrivateKey(KEY);
    await expect(
      registerWallet('mainnet', nodeNaming(NODE), signer, KEY, { agreedFeeKlv: 100 }),
    ).rejects.toThrow(/500 KLV instead of 100 KLV/);
    expect(chain.builds).toEqual([]);
    const ok = await registerWallet('mainnet', nodeNaming(NODE), signer, KEY, { agreedFeeKlv: 500 });
    expect(ok.status).toBe('registered');
  });

  it('spends nothing when the chain cannot say whether the node is active', async () => {
    const chain = fakeChain({ failingView: 'isNodePaused' });
    const signer = await WalletSigner.fromPrivateKey(KEY);
    await expect(registerWallet('mainnet', nodeNaming(NODE), signer, KEY)).rejects.toThrow(/isNodePaused/);
    expect(chain.builds).toEqual([]);
  });

  it('counts the transaction cost: the fee alone is not enough', async () => {
    const chain = fakeChain({ balance: FEE + 10_000_000 });
    const signer = await WalletSigner.fromPrivateKey(KEY);
    const result = await registerWallet('mainnet', nodeNaming(NODE), signer, KEY);
    expect(result.status).toBe('insufficient-funds');
    expect(chain.builds).toEqual([]);
  });
});

describe('Klever error text', () => {
  it.each([200, 400])('reaches the terminal short and without control sequences (HTTP %d)', async (status) => {
    const error = `\u001B[2Jbad ${'x'.repeat(5000)}`;
    vi.stubGlobal('fetch', async () => new Response(JSON.stringify({ error }), { status }));
    const err: Error = await readRegistrationFee('mainnet').then(
      () => { throw new Error('should have failed'); },
      (e) => e,
    );
    expect(err.message).toContain('bad xxx');
    expect(err.message).not.toContain('\u001B');
    expect(err.message.length).toBeLessThan(600);
  });
});

describe('resolveNodeCredit', () => {
  it.each([
    [0, 5000],
    [500, 0],
  ])('needs no node when there is nothing to share: fee %d, share %d', async (feeKlv, shareBps) => {
    fakeChain({ shareBps });
    expect(await resolveNodeCredit('mainnet', nodeNaming(null), 'klv1bot', feeKlv)).toEqual({
      status: 'nothing-to-share',
    });
  });
});
