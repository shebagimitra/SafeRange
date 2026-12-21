// C5 Waiver Manager adversarial and property-based tests (fast-check). Derived from build guide section 6 (C5)
// and contract 9 only. These stay permanently in tests/adversarial/.
// Error pairs match tests/components/waiver-manager.test.ts: self-approval/SELF_APPROVAL, unauthorized/ROLE_REQUIRED,
// state/WAIVER_NOT_PENDING, duration/DURATION_INVALID, validate/INPUT_INVALID.
import * as fc from 'fast-check';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { approveWaiverRequest, createWaiverRequest } from '../../src/components/waiver-manager/index';
import { WaiverRecordSchema } from '../../src/contracts/waiver';
import { SafeRangeError } from '../../src/shared/errors';

const BASE_MS = Date.UTC(2026, 11, 20, 8, 0, 0);
type Obj = Record<string, unknown>;

function iso(offsetMinutes: number): string {
  return new Date(BASE_MS + offsetMinutes * 60_000).toISOString().replace('.000Z', 'Z');
}
function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
}
function pending(requestedBy: string, overrides: Obj = {}): Obj {
  return {
    waiverId: 'FIXTURE:WVR-ADV',
    shiftId: 'FIXTURE:SHIFT-ADV',
    stepId: 'step-1',
    requestedBy,
    approvedBy: null,
    reason: 'FIXTURE:adversarial waiver reason',
    createdAtIso: iso(0),
    expiresAtIso: null,
    status: 'PENDING',
    ...overrides,
  };
}
function approve(overrides: Obj = {}): ReturnType<typeof approveWaiverRequest> {
  return approveWaiverRequest({
    waiver: pending('FIXTURE:op-1'),
    approverId: 'FIXTURE:so-1',
    approverRoles: ['SAFETY_OFFICER'],
    durationMinutes: 60,
    nowIso: iso(5),
    ...overrides,
  } as Parameters<typeof approveWaiverRequest>[0]);
}
function expectC5Error(runIt: () => unknown, step: string, code: string): void {
  expect(runIt).toThrow(SafeRangeError);
  expect(runIt).toThrow(new RegExp(`^\\[C5:${step}\\] ${code}:`));
}
afterEach(() => {
  vi.restoreAllMocks();
});

const idArb = fc.stringMatching(/^[A-Za-z0-9:_-]{1,12}$/).map((s) => `FIXTURE:${s}`);
const idPairArb = fc.tuple(idArb, idArb).filter(([a, b]) => a.trim() !== b.trim());
const roleArb = fc.array(fc.constantFrom('LINE_OPERATOR', 'SUPERVISOR', 'VIEWER', 'safety_officer', ''), { maxLength: 4 });
const rolesWithOfficerArb = fc.tuple(roleArb, roleArb).map(([a, b]) => [...a, 'SAFETY_OFFICER', ...b]);
const durationArb = fc.integer({ min: 15, max: 240 });
const nowOffsetArb = fc.integer({ min: 0, max: 100_000 });

describe('C5 adversarial: the five card cases', () => {
  it('(1) self-approval throws even when the requester has SAFETY_OFFICER', () => {
    expectC5Error(() => approve({ approverId: 'FIXTURE:op-1', approverRoles: ['SAFETY_OFFICER', 'LINE_OPERATOR'] }), 'self-approval', 'SELF_APPROVAL');
  });
  it.each([[0], [-30]])('(2) durationMinutes %i is rejected', (durationMinutes) => {
    expectC5Error(() => approve({ durationMinutes }), 'duration', 'DURATION_INVALID');
  });
  it('(3) durationMinutes 9999 is rejected', () => {
    expectC5Error(() => approve({ durationMinutes: 9999 }), 'duration', 'DURATION_INVALID');
  });
  it('(4) an already REJECTED waiver cannot be approved', () => {
    expectC5Error(() => approve({ waiver: pending('FIXTURE:op-1', { status: 'REJECTED' }) }), 'state', 'WAIVER_NOT_PENDING');
  });
  it('(5) property: approvedBy !== requestedBy on every successful approval', () => {
    fc.assert(
      fc.property(idPairArb, rolesWithOfficerArb, durationArb, ([requester, approver], roles, durationMinutes) => {
        const record = approve({ waiver: pending(requester), approverId: approver, approverRoles: roles, durationMinutes });
        expect(record.approvedBy).not.toBeNull();
        expect(record.approvedBy).not.toBe(record.requestedBy);
      }),
    );
  });
});

describe('C5 adversarial: self-approval is unbypassable', () => {
  it('property: any padding of the requester id still throws self-approval, whatever the roles', () => {
    fc.assert(
      fc.property(idArb, fc.constantFrom('', ' ', '\t', '\n ', '  '), fc.constantFrom('', ' ', '\t', ' \n'), roleArb, durationArb, (requester, pre, post, roles, durationMinutes) => {
        expectC5Error(
          () => approve({ waiver: pending(requester), approverId: `${pre}${requester}${post}`, approverRoles: roles, durationMinutes }),
          'self-approval',
          'SELF_APPROVAL',
        );
      }),
    );
  });
  it('a requester id that itself has surrounding whitespace is still matched', () => {
    expectC5Error(() => approve({ waiver: pending('  FIXTURE:op-1 '), approverId: 'FIXTURE:op-1' }), 'self-approval', 'SELF_APPROVAL');
  });
});

describe('C5 adversarial: authorisation', () => {
  it('property: roles without the exact SAFETY_OFFICER string always throw unauthorized', () => {
    fc.assert(
      fc.property(idPairArb, roleArb, durationArb, ([requester, approver], roles, durationMinutes) => {
        expectC5Error(() => approve({ waiver: pending(requester), approverId: approver, approverRoles: roles, durationMinutes }), 'unauthorized', 'ROLE_REQUIRED');
      }),
    );
  });
  it.each([[' SAFETY_OFFICER'], ['Safety_Officer'], ['SAFETY_OFFICER '], ['SAFETY-OFFICER']])('role lookalike %j does not authorise', (role) => {
    expectC5Error(() => approve({ approverRoles: [role] }), 'unauthorized', 'ROLE_REQUIRED');
  });
});

describe('C5 adversarial: duration bounds', () => {
  it('property: any integer outside 15..240 is rejected', () => {
    fc.assert(
      fc.property(fc.oneof(fc.integer({ min: -1_000_000, max: 14 }), fc.integer({ min: 241, max: 1_000_000 })), (durationMinutes) => {
        expectC5Error(() => approve({ durationMinutes }), 'duration', 'DURATION_INVALID');
      }),
    );
  });
  it('property: any non-integer double is rejected', () => {
    fc.assert(
      fc.property(fc.double({ min: 15, max: 240, noNaN: true }).filter((n) => !Number.isInteger(n)), (durationMinutes) => {
        expectC5Error(() => approve({ durationMinutes }), 'duration', 'DURATION_INVALID');
      }),
    );
  });
  it.each([[Number.NaN], [Number.POSITIVE_INFINITY], [Number.NEGATIVE_INFINITY], [null], [undefined], ['60'], [{}], [[60]], [true]])(
    'non-finite or non-number durationMinutes %s is rejected',
    (durationMinutes) => {
      expectC5Error(() => approve({ durationMinutes }), 'duration', 'DURATION_INVALID');
    },
  );
  it('boundaries 15 and 240 succeed, 14 and 241 fail', () => {
    expect(approve({ durationMinutes: 15 }).status).toBe('APPROVED');
    expect(approve({ durationMinutes: 240 }).status).toBe('APPROVED');
    expectC5Error(() => approve({ durationMinutes: 14 }), 'duration', 'DURATION_INVALID');
    expectC5Error(() => approve({ durationMinutes: 241 }), 'duration', 'DURATION_INVALID');
  });
});

describe('C5 adversarial: waiver state machine', () => {
  it.each([['APPROVED'], ['REJECTED'], ['EXPIRED']])('%s waivers can never be approved or re-approved', (status) => {
    const waiver = pending('FIXTURE:op-1', { status, approvedBy: status === 'APPROVED' ? 'FIXTURE:so-9' : null, expiresAtIso: status === 'APPROVED' ? iso(120) : null });
    expectC5Error(() => approve({ waiver }), 'state', 'WAIVER_NOT_PENDING');
  });
  it.each([[null], [undefined], [42], ['PENDING'], [[]], [{}], [{ ...pending('FIXTURE:op-1'), status: 'pending' }], [{ ...pending('FIXTURE:op-1'), status: 'UNKNOWN' }]])(
    'malformed waiver %j is rejected as validate',
    (waiver) => {
      expectC5Error(() => approve({ waiver }), 'validate', 'INPUT_INVALID');
    },
  );
});

describe('C5 adversarial: approval invariants (property)', () => {
  it('property: expiresAtIso > createdAtIso, status APPROVED, exact nowIso + duration, schema-valid', () => {
    fc.assert(
      fc.property(idPairArb, rolesWithOfficerArb, durationArb, nowOffsetArb, ([requester, approver], roles, durationMinutes, nowOffset) => {
        const record = approve({ waiver: pending(requester), approverId: approver, approverRoles: roles, durationMinutes, nowIso: iso(nowOffset) });
        expect(record.status).toBe('APPROVED');
        expect(record.expiresAtIso).toBe(iso(nowOffset + durationMinutes));
        expect(Date.parse(record.expiresAtIso as string)).toBeGreaterThan(Date.parse(record.createdAtIso));
        expect(record.approvedBy).toBe(approver);
        expect(WaiverRecordSchema.safeParse(record).success).toBe(true);
      }),
    );
  });
  it('property: createWaiverRequest always yields a PENDING record created at nowIso', () => {
    fc.assert(
      fc.property(idArb, idArb, idArb, idArb, fc.stringMatching(/^[a-z ]{10,40}$/), nowOffsetArb, (waiverId, shiftId, stepId, requestedBy, reason, nowOffset) => {
        const record = createWaiverRequest({ waiverId, shiftId, stepId, requestedBy, reason, nowIso: iso(nowOffset) });
        expect(record.status).toBe('PENDING');
        expect(record.approvedBy).toBeNull();
        expect(record.expiresAtIso).toBeNull();
        expect(record.createdAtIso).toBe(iso(nowOffset));
        expect(WaiverRecordSchema.safeParse(record).success).toBe(true);
      }),
    );
  });
  it('property: reasons shorter than 10 characters always fail as validate', () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 9 }), (reason) => {
        expectC5Error(() => createWaiverRequest({ waiverId: 'FIXTURE:W', shiftId: 'FIXTURE:S', stepId: 'step-1', requestedBy: 'FIXTURE:op-1', reason, nowIso: iso(0) }), 'validate', 'INPUT_INVALID');
      }),
    );
  });
  it.each([['  '], ['\t\n']])('blank ids %j fail as validate', (blank) => {
    for (const key of ['waiverId', 'shiftId', 'stepId', 'requestedBy']) {
      expectC5Error(
        () => createWaiverRequest({ waiverId: 'FIXTURE:W', shiftId: 'FIXTURE:S', stepId: 'step-1', requestedBy: 'FIXTURE:op-1', reason: 'FIXTURE:long enough', nowIso: iso(0), [key]: blank }),
        'validate',
        'INPUT_INVALID',
      );
    }
  });
});

describe('C5 adversarial: purity', () => {
  it('property: deep-frozen waiver and approverRoles are never mutated and Date.now is never called', () => {
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => {
      throw new Error('Date.now must not be called');
    });
    fc.assert(
      fc.property(idPairArb, rolesWithOfficerArb, durationArb, nowOffsetArb, ([requester, approver], roles, durationMinutes, nowOffset) => {
        const waiver = deepFreeze(pending(requester));
        const approverRoles = deepFreeze([...roles]);
        const waiverBefore = JSON.stringify(waiver);
        const rolesBefore = JSON.stringify(approverRoles);
        const record = approveWaiverRequest({ waiver, approverId: approver, approverRoles, durationMinutes, nowIso: iso(nowOffset) });
        expect(JSON.stringify(waiver)).toBe(waiverBefore);
        expect(JSON.stringify(approverRoles)).toBe(rolesBefore);
        expect(record).not.toBe(waiver);
      }),
    );
    expect(nowSpy).not.toHaveBeenCalled();
  });
  it('frozen inputs also survive the failure paths without mutation', () => {
    const waiver = deepFreeze(pending('FIXTURE:op-1'));
    const approverRoles = deepFreeze(['LINE_OPERATOR']);
    const before = JSON.stringify([waiver, approverRoles]);
    expectC5Error(() => approveWaiverRequest({ waiver, approverId: 'FIXTURE:so-1', approverRoles, durationMinutes: 60, nowIso: iso(5) }), 'unauthorized', 'ROLE_REQUIRED');
    expect(JSON.stringify([waiver, approverRoles])).toBe(before);
  });
  it('two identical approvals return equal but independent records', () => {
    const a = approve();
    const b = approve();
    expect(a).toEqual(b);
    expect(a).not.toBe(b);
  });
});
