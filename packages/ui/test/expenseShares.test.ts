import { describe, expect, it } from 'vitest';

import { computeShares } from '../src/online/lib/expenseShares.js';

describe('expense share adapter', () => {
  it('exclude_all produces personal zero shares for every active member', () => {
    expect(computeShares(1234, 'exclude_all', ['a', 'b', 'c'], { excluded: ['b'] })).toEqual([
      { member_id: 'a', amount: 0 },
      { member_id: 'b', amount: 0 },
      { member_id: 'c', amount: 0 },
    ]);
  });
});
