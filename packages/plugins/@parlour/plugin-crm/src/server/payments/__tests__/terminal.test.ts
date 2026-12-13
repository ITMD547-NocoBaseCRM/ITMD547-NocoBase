import { describe, expect, it } from 'vitest';
import { outcomeOf } from '../terminal';

describe('card reader outcome', () => {
  const reader = (status: string | null, pi = 'pi_1', failureMessage: string | null = null) => ({ action: status ? { type: 'process_payment_intent', status, failureMessage, paymentIntentId: pi } : null });
  it('reads the intent first, then the reader action for this payment', () => {
    expect(outcomeOf({ status: 'succeeded', lastError: null }, reader('in_progress'), 'pi_1')).toEqual({ outcome: 'succeeded', message: null });
    expect(outcomeOf({ status: 'canceled', lastError: null }, null, 'pi_1').outcome).toBe('cancelled');
    expect(outcomeOf({ status: 'requires_payment_method', lastError: null }, reader('failed', 'pi_1', 'Card declined'), 'pi_1')).toEqual({ outcome: 'failed', message: 'Card declined' });
    expect(outcomeOf({ status: 'requires_payment_method', lastError: null }, reader('failed', 'pi_other', 'old'), 'pi_1').outcome).toBe('waiting');
    expect(outcomeOf({ status: 'requires_payment_method', lastError: null }, reader('in_progress'), 'pi_1').outcome).toBe('waiting');
    expect(outcomeOf({ status: 'processing', lastError: null }, reader('succeeded'), 'pi_1').outcome).toBe('waiting');
  });
});
