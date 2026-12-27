import { describe, expect, it } from 'vitest';
import { dailyBudgetWarning, describeCost, describeCredit, parseArgs, startupRefusal } from './index.js';

/**
 * `index.ts` is mostly CLI orchestration and isn't otherwise unit-tested,
 * but `dailyBudgetWarning` is pure logic extracted specifically so this real
 * user-reported bug (config-time validation always assumed the unverified
 * tier, hard-failing startup for a registered wallet with a legitimately
 * higher cadence) has a direct test rather than relying on a full `run()`
 * integration test against a live chain.
 */
describe('dailyBudgetWarning', () => {
  it('warns when the cadence exceeds 80% of the unverified daily ceiling', () => {
    // 2/hour x 24h = 48, > 50 x 0.8 = 40.
    const warning = dailyBudgetWarning(2, 50, false);
    expect(warning).toContain('unregistered tier');
    expect(warning).toContain('--register');
  });

  it('does NOT warn for the same cadence once the wallet is registered', () => {
    // Same 2/hour, but against the registered ceiling (300): 48 <= 240.
    // This is the exact bug: the old check always used the unverified
    // ceiling and would have failed here even though this is safe.
    expect(dailyBudgetWarning(2, 300, true)).toBeUndefined();
  });

  it('still warns for a registered wallet whose cadence exceeds ITS ceiling', () => {
    // 11/hour x 24h = 264, > 300 x 0.8 = 240.
    const warning = dailyBudgetWarning(11, 300, true);
    expect(warning).toContain('registered tier');
    expect(warning).not.toContain('--register'); // already registered, nothing to suggest
  });

  it('returns undefined right at the boundary (exactly 80%)', () => {
    // 1/hour x 24h = 24, exactly 80% of a 30/day ceiling.
    expect(dailyBudgetWarning(1, 30, false)).toBeUndefined();
  });
});

describe('startupRefusal', () => {
  it('lets a panel-only bot run with no modules enabled', () => {
    // THE scenario the module contract exists to allow: news disabled, panel on.
    // Before the contract this was a hard error ("no sources are enabled"),
    // which made a panel-only bot impossible — even though the panel is how an
    // operator configures the bot in the first place.
    expect(startupRefusal({ moduleCount: 0, once: false, panelEnabled: true })).toBeNull();
  });

  it('refuses when nothing is enabled and the panel is off', () => {
    // Nothing to do and no way to reach it — it would idle forever.
    const msg = startupRefusal({ moduleCount: 0, once: false, panelEnabled: false });
    expect(msg).toContain('Nothing to run');
    expect(msg).toContain('panel.enabled');
  });

  it('refuses --once with no modules, even when the panel is on', () => {
    // `--once` exits immediately, so a panel it would never serve is no reason
    // to start.
    const msg = startupRefusal({ moduleCount: 0, once: true, panelEnabled: true });
    expect(msg).toContain('--once has nothing to do');
  });

  it('proceeds whenever any module is enabled', () => {
    for (const once of [true, false]) {
      for (const panelEnabled of [true, false]) {
        expect(startupRefusal({ moduleCount: 1, once, panelEnabled })).toBeNull();
      }
    }
  });
});

describe('--register', () => {
  it('shows the registration fee as part of the price, not the transaction cost alone', () => {
    const line = describeCost({ registrationFeeKlv: 500, totalCostKlv: 516 });
    expect(line).toContain('~516 KLV');
    expect(line).toContain('500 KLV registration fee');
  });

  it('stops when the node would receive nothing, and names the way out', () => {
    const { refusal } = describeCredit(
      { status: 'unavailable', reason: 'no-operator' },
      'https://node.example',
      false,
    );
    expect(refusal).toContain('nothing was spent');
    expect(refusal).toContain('https://node.example');
    expect(refusal).toContain('--no-node-credit');
  });

  it('goes on only with --no-node-credit, which is off by default', () => {
    expect(parseArgs(['--register']).noNodeCredit).toBe(false);
    expect(parseArgs(['--register', '--yes']).noNodeCredit).toBe(false);
    expect(parseArgs(['--register', '--no-node-credit']).noNodeCredit).toBe(true);
    const result = describeCredit({ status: 'unavailable', reason: 'no-operator' }, 'x', true);
    expect(result.refusal).toBeUndefined();
    expect(result.line).toContain('receives nothing');
  });

  it('names the credited node, and says so when there is nothing to share', () => {
    expect(describeCredit({ status: 'credited', node: 'klv1node' }, 'x', false).line).toContain('klv1node');
    expect(describeCredit({ status: 'nothing-to-share' }, 'x', false).line).toContain('shares no fee with nodes');
  });
});
