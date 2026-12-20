import { describe, expect, it } from 'vitest';
import { hashCanonicalValue, type CanonicalValue } from '../src/canonical';
import { SYNC_ERROR_CODES } from '../src/errors';
import {
  attachmentRegisterPath,
  classifyRegisterPath,
  escapePathSegment,
  expenseRegisterPath,
  itineraryVersionRegisterPath,
  memberRegisterPath,
  parsePath,
  parseRegisterPath,
  planRegisterPath,
  unescapePathSegment,
  unparsePath,
  validateRegisterValue,
  PLAN_REGISTER_FIELDS,
} from '../src/registers';
import {
  SHA_ATTACHMENT,
  SHA_FINGERPRINT_A,
  attachmentMeta,
  expenseRevision,
  itineraryContent,
  lifecycle,
  memberProfile,
} from './helpers';

function expectValid(path: string, value: unknown): CanonicalValue {
  const result = validateRegisterValue(path, value);
  if (!result.ok) throw new Error(`expected valid ${path}: ${result.message}`);
  expect(result.path).toBe(path);
  expect(result.valueHash).toBe(hashCanonicalValue(result.value));
  return result.value;
}

function expectInvalid(path: string, value: unknown, code = SYNC_ERROR_CODES.INVALID_REGISTER_VALUE): void {
  const result = validateRegisterValue(path, value);
  expect(result.ok).toBe(false);
  if (!result.ok) expect(result.code).toBe(code);
}

function expectPathInvalid(path: unknown): void {
  const result = validateRegisterValue(path as string, 'x');
  expect(result.ok).toBe(false);
  if (!result.ok) expect(result.code).toBe(SYNC_ERROR_CODES.INVALID_REGISTER_PATH);
}

describe('register path grammar', () => {
  it('escapes and unescapes JSON-Pointer style segments', () => {
    expect(escapePathSegment('a/b~c')).toBe('a~1b~0c');
    expect(unescapePathSegment('a~1b~0c')).toBe('a/b~c');
    expect(escapePathSegment('~0')).toBe('~00');
    expect(unescapePathSegment('~00')).toBe('~0');
    expect(parsePath('member/a~1b~0c/role')).toEqual(['member', 'a/b~c', 'role']);
    expect(unparsePath(['member', 'a/b~c', 'role'])).toBe('member/a~1b~0c/role');
  });

  it('rejects malformed paths and invalid escapes', () => {
    for (const path of [
      '',
      'plan/',
      '/plan/title',
      'plan//title',
      'plan/title~2',
      'plan/title~',
      'member/~2/role',
      'plan/e\u0301',
    ]) {
      expect(() => parsePath(path)).toThrow();
    }
    // 语法合法但不在规范分类中的路径同样被寄存器解析拒绝。
    for (const path of ['plan', 'plan/title/extra', 'Plan/title', 'unknown/x', 'plan/e\u0301']) {
      expectPathInvalid(path);
    }
    expect(() => unescapePathSegment('')).toThrow();
    expect(() => escapePathSegment('')).toThrow();
    expect(() => escapePathSegment('e\u0301')).toThrow();
    expect(() => unparsePath([])).toThrow();
  });

  it('builds paths with escaping and classifies all register kinds', () => {
    expect(planRegisterPath('title')).toBe('plan/title');
    expect(memberRegisterPath('m-1', 'profile')).toBe('member/m-1/profile');
    expect(itineraryVersionRegisterPath('v-1', 'content')).toBe('itineraryVersion/v-1/content');
    expect(expenseRegisterPath('e-1', 'revision')).toBe('expense/e-1/revision');
    expect(attachmentRegisterPath('a-1', 'meta')).toBe('attachment/a-1/meta');

    expect(parseRegisterPath(memberRegisterPath('a/b~c', 'role'))).toEqual({
      kind: 'member',
      entityId: 'a/b~c',
      field: 'role',
      path: 'member/a~1b~0c/role',
    });
    expect(classifyRegisterPath('itineraryVersion/v-1/lifecycle')).toEqual({
      kind: 'itineraryVersion',
      entityId: 'v-1',
      field: 'lifecycle',
      path: 'itineraryVersion/v-1/lifecycle',
    });
    expect(parseRegisterPath('expense/e-1/revision').kind).toBe('expense');
    expect(parseRegisterPath('attachment/a-1/meta').kind).toBe('attachment');
    expect(parseRegisterPath('plan/lifecycle')).toEqual({
      kind: 'plan',
      field: 'lifecycle',
      path: 'plan/lifecycle',
    });
    expect(PLAN_REGISTER_FIELDS).toContain('activeVersionId');
  });

  it('rejects server-derived or duplicated fields as registers', () => {
    for (const path of [
      'plan/owner_user_id',
      'plan/isActive',
      'plan/revision',
      'plan/search_text',
      'plan/public_roster_json',
      'plan/version_no',
      'member/m-1/userId',
      'member/m-1/contact',
      'member/m-1/contactType',
      'itineraryVersion/v-1/versionNo',
      'itineraryVersion/v-1/isActive',
      'expense/e-1/receipts_json',
      'expense/e-1/revision_no',
      'attachment/a-1/expenseId',
      'expense/e-1/meta',
      'attachment/a-1/content',
    ]) {
      expectPathInvalid(path);
      expect(() => parseRegisterPath(path)).toThrow();
    }
  });
});

describe('plan register validation', () => {
  it('accepts all canonical plan register shapes', () => {
    expectValid('plan/title', 'Trip');
    expectValid('plan/origin', 'Shanghai');
    expectValid('plan/destinations', ['Tokyo', '京都']);
    expectValid('plan/dates', { from: '2026-01-01', to: null });
    expectValid('plan/travelers', 2);
    expectValid('plan/budget', { minYuan: 1000, maxYuan: null });
    expectValid('plan/preferences', { pace: 'relaxed', nested: { budget: 3 } });
    expectValid('plan/accommodationStandard', '舒适型');
    expectValid('plan/accommodationStandard', null);
    expectValid('plan/memberRoles', ['owner', 'participant']);
    expectValid('plan/notes', null);
    expectValid('plan/notes', 'Bring adapter');
    expectValid('plan/lifecycle', lifecycle(false, null));
    expectValid('plan/lifecycle', lifecycle(true, '2026-01-02T00:00:00.000Z'));
    expectValid('plan/activeVersionId', null);
    expectValid('plan/activeVersionId', 'v-1');
  });

  it('normalizes NFC and rejects non-canonical values', () => {
    const result = validateRegisterValue('plan/title', 'e\u0301');
    expect(result.ok).toBe(true);
    if (result.ok) expect(result.value).toBe('é');

    expectInvalid('plan/title', 123);
    expectInvalid('plan/title', null);
    expectInvalid('plan/title', undefined);
    expectInvalid('plan/title', 'bad\ud800');
    expectInvalid('plan/destinations', ['ok', 1]);
    expectInvalid('plan/dates', { from: '2026/01/01', to: null });
    expectInvalid('plan/dates', { from: '2026-01-01' });
    expectInvalid('plan/dates', { from: null, to: null, extra: true });
    expectInvalid('plan/travelers', 1.5);
    expectInvalid('plan/travelers', -1);
    expectInvalid('plan/travelers', 2 ** 53);
    expectInvalid('plan/budget', { minYuan: 1.5, maxYuan: null });
    expectInvalid('plan/budget', { minYuan: 1 });
    expectInvalid('plan/preferences', []);
    expectInvalid('plan/preferences', null);
    expectValid('plan/preferences', { nested: 1.5 });
    expectInvalid('plan/preferences', { nested: -0 });
    expectInvalid('plan/accommodationStandard', 5);
    expectInvalid('plan/memberRoles', 'owner');
    expectInvalid('plan/lifecycle', { deleted: 'yes', deletedAt: null });
    expectInvalid('plan/lifecycle', { deleted: false });
    expectInvalid('plan/lifecycle', { deleted: false, deletedAt: 1 });
    expectInvalid('plan/activeVersionId', '');
    expectInvalid('plan/activeVersionId', 5);
  });
});

describe('member register validation', () => {
  it('accepts profile, role and lifecycle', () => {
    expectValid('member/m-1/profile', memberProfile('张三', 3));
    expectValid('member/m-1/role', 'owner');
    expectValid('member/m-1/role', 'admin');
    expectValid('member/m-1/role', 'participant');
    expectValid('member/m-1/lifecycle', { status: 'active' });
    expectValid('member/m-1/lifecycle', { status: 'left' });
  });

  it('rejects invalid member values', () => {
    expectInvalid('member/m-1/profile', { displayName: 'A' });
    expectInvalid('member/m-1/profile', { displayName: 'A', seq: 1.5 });
    expectInvalid('member/m-1/profile', { displayName: 'A', seq: -1 });
    expectInvalid('member/m-1/profile', { displayName: 'A', seq: 0, extra: 1 });
    expectInvalid('member/m-1/role', 'superuser');
    expectInvalid('member/m-1/role', null);
    expectInvalid('member/m-1/lifecycle', { status: 'exited' });
    expectInvalid('member/m-1/lifecycle', { status: 'active', extra: true });
  });
});

describe('itinerary version content validation', () => {
  it('accepts canonical immutable content, with and without importReport', () => {
    expectValid('itineraryVersion/v-1/content', itineraryContent());
    expectValid(
      'itineraryVersion/v-1/content',
      itineraryContent({
        importReport: { warnings: [], notes: 'ok' },
        createdByMemberId: 'm-1',
        note: 'note',
        source: 'ai',
        importLevel: 'L0',
      }),
    );
    expectValid('itineraryVersion/v-1/content', itineraryContent({ importReport: null }));
    expectValid('itineraryVersion/v-1/lifecycle', lifecycle());
  });

  it('rejects missing, extra, forbidden and mistyped fields', () => {
    const base = itineraryContent();
    for (const field of Object.keys(base)) {
      const copy = { ...base };
      delete copy[field];
      expectInvalid('itineraryVersion/v-1/content', copy);
    }
    expectInvalid('itineraryVersion/v-1/content', itineraryContent({ versionNo: 1 }));
    expectInvalid('itineraryVersion/v-1/content', itineraryContent({ isActive: true }));
    expectInvalid('itineraryVersion/v-1/content', itineraryContent({ dayCount: -1 }));
    expectInvalid('itineraryVersion/v-1/content', itineraryContent({ dayCount: 1.5 }));
    expectInvalid('itineraryVersion/v-1/content', itineraryContent({ data: [] }));
    expectInvalid('itineraryVersion/v-1/content', itineraryContent({ data: null }));
    expectInvalid('itineraryVersion/v-1/content', itineraryContent({ phases: [{}, 'x'] }));
    expectInvalid('itineraryVersion/v-1/content', itineraryContent({ phases: {} }));
    expectInvalid('itineraryVersion/v-1/content', itineraryContent({ fingerprint: 'abc' }));
    expectInvalid(
      'itineraryVersion/v-1/content',
      itineraryContent({ fingerprint: `sha256:${'A'.repeat(64)}` }),
    );
    expectInvalid('itineraryVersion/v-1/content', itineraryContent({ contractVersion: '' }));
    expectInvalid('itineraryVersion/v-1/content', itineraryContent({ rendererVersion: 1.5 }));
    expectInvalid('itineraryVersion/v-1/content', itineraryContent({ source: 'cloud' }));
    expectInvalid('itineraryVersion/v-1/content', itineraryContent({ importLevel: 'L9' }));
    expectInvalid('itineraryVersion/v-1/content', itineraryContent({ note: 7 }));
    expectInvalid('itineraryVersion/v-1/content', itineraryContent({ createdByMemberId: '' }));
    expectInvalid('itineraryVersion/v-1/content', itineraryContent({ importReport: 5 }));
    expectInvalid('itineraryVersion/v-1/content', itineraryContent({ title: null }));
    expectInvalid('itineraryVersion/v-1/lifecycle', { deleted: 1, deletedAt: null });
  });
});

describe('expense revision validation', () => {
  it('accepts canonical revision values with decimal strings and cents', () => {
    expectValid('expense/e-1/revision', expenseRevision());
    expectValid(
      'expense/e-1/revision',
      expenseRevision({
        fxRate: '7.1234',
        quantity: '0.5',
        currency: 'JPY',
        unitPriceCents: null,
        phaseId: 'phase-1',
        note: 'dinner',
        attachmentIds: ['a-1', 'a-2'],
        relatedExpenseId: 'e-0',
        budgetItemId: 'b-1',
        nodeKey: 'day-1-node-2',
      }),
    );
    expectValid('expense/e-1/lifecycle', lifecycle(true, '2026-01-03T00:00:00.000Z'));
  });

  it('rejects missing and forbidden fields', () => {
    const base = expenseRevision();
    for (const field of Object.keys(base)) {
      const copy = { ...base };
      delete copy[field];
      expectInvalid('expense/e-1/revision', copy);
    }
    expectInvalid('expense/e-1/revision', expenseRevision({ receipts_json: [] }));
    expectInvalid('expense/e-1/revision', expenseRevision({ revision: 3 }));
    expectInvalid('expense/e-1/revision', expenseRevision({ version_no: 1 }));
    expectInvalid('expense/e-1/revision', expenseRevision({ amount: 120 }));
  });

  it('rejects non-integer cents, bad decimals and bad enums', () => {
    expectInvalid('expense/e-1/revision', expenseRevision({ amountCents: 120.5 }));
    expectInvalid('expense/e-1/revision', expenseRevision({ amountCents: -1 }));
    expectInvalid('expense/e-1/revision', expenseRevision({ amountCnyCents: -1 }));
    expectInvalid('expense/e-1/revision', expenseRevision({ unitPriceCents: -1 }));
    expectInvalid('expense/e-1/revision', expenseRevision({ shares: { 'm-1': -1 } }));
    expectInvalid('expense/e-1/revision', expenseRevision({ amountCnyCents: '12000' }));
    expectInvalid('expense/e-1/revision', expenseRevision({ unitPriceCents: 1.5 }));
    expectInvalid('expense/e-1/revision', expenseRevision({ fxRate: 7.1 }));
    expectInvalid('expense/e-1/revision', expenseRevision({ fxRate: '1e3' }));
    expectInvalid('expense/e-1/revision', expenseRevision({ fxRate: '-1' }));
    expectInvalid('expense/e-1/revision', expenseRevision({ fxRate: '01' }));
    expectInvalid('expense/e-1/revision', expenseRevision({ quantity: 2 }));
    expectInvalid('expense/e-1/revision', expenseRevision({ quantity: '1.' }));
    expectInvalid('expense/e-1/revision', expenseRevision({ occurredOn: '2026/01/02' }));
    expectInvalid('expense/e-1/revision', expenseRevision({ category: '未知' }));
    expectInvalid('expense/e-1/revision', expenseRevision({ paymentMethod: '比特币' }));
    expectInvalid('expense/e-1/revision', expenseRevision({ splitMode: 'custom' }));
    expectInvalid('expense/e-1/revision', expenseRevision({ unitBasis: 'per_kg' }));
    expectInvalid('expense/e-1/revision', expenseRevision({ currency: '' }));
    expectInvalid('expense/e-1/revision', expenseRevision({ payerId: '' }));
    expectInvalid('expense/e-1/revision', expenseRevision({ phaseAuto: 'true' }));
    expectInvalid('expense/e-1/revision', expenseRevision({ phaseId: 1 }));
    expectInvalid('expense/e-1/revision', expenseRevision({ participants: 'm-1' }));
    expectInvalid('expense/e-1/revision', expenseRevision({ participants: [''] }));
    expectInvalid('expense/e-1/revision', expenseRevision({ shares: { 'm-1': 1.5 } }));
    expectInvalid('expense/e-1/revision', expenseRevision({ shares: { 'm-1': '100' } }));
    expectInvalid('expense/e-1/revision', expenseRevision({ shares: [] }));
    expectInvalid('expense/e-1/revision', expenseRevision({ attachmentIds: [1] }));
    expectInvalid('expense/e-1/revision', expenseRevision({ attachmentIds: [''] }));
    expectInvalid('expense/e-1/revision', expenseRevision({ note: 1 }));
    expectInvalid('expense/e-1/revision', expenseRevision({ createdAt: '' }));
  });
});

describe('attachment meta and lifecycle validation', () => {
  it('accepts canonical metadata (no expenseId ownership field)', () => {
    expectValid('attachment/a-1/meta', attachmentMeta());
    expectValid('attachment/a-1/meta', attachmentMeta({ sha256: 'd'.repeat(64) }));
    expectValid('attachment/a-1/lifecycle', lifecycle());
  });

  it('rejects invalid metadata', () => {
    expectInvalid('attachment/a-1/meta', attachmentMeta({ expenseId: 'e-1' }));
    expectInvalid('attachment/a-1/meta', attachmentMeta({ fileName: '' }));
    expectInvalid('attachment/a-1/meta', attachmentMeta({ mimeType: 1 }));
    expectInvalid('attachment/a-1/meta', attachmentMeta({ byteSize: -1 }));
    expectInvalid('attachment/a-1/meta', attachmentMeta({ byteSize: 1.5 }));
    expectInvalid('attachment/a-1/meta', attachmentMeta({ sha256: 'abc' }));
    expectInvalid('attachment/a-1/meta', attachmentMeta({ sha256: 'A'.repeat(64) }));
    expectInvalid('attachment/a-1/meta', attachmentMeta({ createdAt: '' }));
    expectInvalid('attachment/a-1/meta', attachmentMeta({ sha256: SHA_ATTACHMENT, extra: 1 }));
    expectInvalid('attachment/a-1/lifecycle', lifecycle(false, 123 as unknown as string));
    expectInvalid('attachment/a-1/lifecycle', lifecycle(false, ''));
  });
});

describe('validation result contract', () => {
  it('returns structured failures with error codes', () => {
    const pathFailure = validateRegisterValue('plan/unknown', 'x');
    expect(pathFailure.ok).toBe(false);
    if (!pathFailure.ok) expect(pathFailure.code).toBe(SYNC_ERROR_CODES.INVALID_REGISTER_PATH);

    const valueFailure = validateRegisterValue('plan/travelers', 1.5);
    expect(valueFailure.ok).toBe(false);
    if (!valueFailure.ok) expect(valueFailure.code).toBe(SYNC_ERROR_CODES.INVALID_REGISTER_VALUE);

    const ok = validateRegisterValue('plan/lifecycle', lifecycle());
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.path).toBe('plan/lifecycle');
      expect(ok.valueHash).toBe(hashCanonicalValue(ok.value));
      expect(ok.descriptor).toEqual({ kind: 'plan', field: 'lifecycle', path: 'plan/lifecycle' });
    }
  });

  it('accepts uppercase sha prefix shape? only lowercase canonical hashes', () => {
    expectInvalid('attachment/a-1/meta', attachmentMeta({ sha256: SHA_FINGERPRINT_A.toUpperCase() }));
  });
});
