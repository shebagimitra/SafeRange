// C5 Waiver Manager unit tests. Derived from build guide section 6 (C5) and contract 9 (WaiverRecord) only.
// Error contract asserted here (the C5 builder must match every (step, code) pair):
//   [C5:validate]      INPUT_INVALID   (blank/non-string ids, reason < 10 chars, malformed waiver, non-array/non-string roles)
//   [C5:validate]      NOW_ISO_INVALID (nowIso not a valid ISO UTC datetime)
//   [C5:self-approval] SELF_APPROVAL   (approverId === waiver.requestedBy after trim; even with SAFETY_OFFICER)
//   [C5:unauthorized]  ROLE_REQUIRED   (approverRoles lacks "SAFETY_OFFICER")
//   [C5:state]         WAIVER_NOT_PENDING (waiver.status is APPROVED | REJECTED | EXPIRED)
//   [C5:duration]      DURATION_INVALID (not a finite integer, or outside 15..240 inclusive)
// Check order: validate -> self-approval -> unauthorized -> state -> duration (self-approval wins over unauthorized).
// Timestamps are emitted as "YYYY-MM-DDTHH:MM:SSZ" (no milliseconds), computed from nowIso only, never Date.now().
import { describe, expect, it, vi } from 'vitest';
import { approveWaiverRequest, createWaiverRequest } from '../../src/components/waiver-manager/index';
import { WaiverRecordSchema } from '../../src/contracts/waiver';
import { SafeRangeError } from '../../src/shared/errors';
import waiverFixture from '../fixtures/waiver.fixture.json';

const NOW = '2026-12-20T06:30:00Z';
const APPROVE_NOW = '2026-12-20T07:00:00Z';
type Obj = Record<string, unknown>;

function requestInput(overrides: Obj = {}): Parameters<typeof createWaiverRequest>[0] {
  return {
    waiverId: 'FIXTURE:WVR-01',
    shiftId: 'FIXTURE:SHIFT-403',
    stepId: 'step-2',
    reason: 'FIXTURE:Sampling port blocked; manual sample taken under supervision',
    requestedBy: 'FIXTURE:op-1',
    nowIso: NOW,
    ...overrides,
  };
}
function pending(overrides: Obj = {}): Obj {
  return { ...waiverFixture, approvedBy: null, expiresAtIso: null, status: 'PENDING', ...overrides };
}
function approveInput(overrides: Obj = {}): Parameters<typeof approveWaiverRequest>[0] {
  return {
    waiver: pending(),
    approverId: 'FIXTURE:safety-officer-1',
    approverRoles: ['SAFETY_OFFICER'],
    durationMinutes: 60,
    nowIso: APPROVE_NOW,
    ...overrides,
  } as Parameters<typeof approveWaiverRequest>[0];
}
function expectC5Error(runIt: () => unknown, step: string, code: string): void {
  expect(runIt).toThrow(SafeRangeError);
  expect(runIt).toThrow(new RegExp(`^\\[C5:${step}\\] ${code}:`));
}

describe('C5 createWaiverRequest: happy path', () => {
  it('produces a PENDING record with null approvedBy/expiresAtIso and createdAtIso = nowIso', () => {
    const record = createWaiverRequest(requestInput());
    expect(record).toEqual({
      waiverId: 'FIXTURE:WVR-01',
      shiftId: 'FIXTURE:SHIFT-403',
      stepId: 'step-2',
      requestedBy: 'FIXTURE:op-1',
      approvedBy: null,
      reason: 'FIXTURE:Sampling port blocked; manual sample taken under supervision',
      createdAtIso: NOW,
      expiresAtIso: null,
      status: 'PENDING',
    });
    expect(WaiverRecordSchema.safeParse(record).success).toBe(true);
  });
  it('accepts a reason of exactly 10 characters', () => {
    expect(createWaiverRequest(requestInput({ reason: '0123456789' })).reason).toBe('0123456789');
  });
  it('does not read the wall clock', () => {
    const spy = vi.spyOn(Date, 'now').mockImplementation(() => {
      throw new Error('Date.now must not be called');
    });
    expect(() => createWaiverRequest(requestInput())).not.toThrow();
    spy.mockRestore();
  });
});

describe('C5 createWaiverRequest: failure cases', () => {
  it.each([
    ['reason of 9 chars', { reason: '012345678' }],
    ['empty reason', { reason: '' }],
    ['blank waiverId', { waiverId: '   ' }],
    ['empty shiftId', { shiftId: '' }],
    ['blank stepId', { stepId: ' ' }],
    ['blank requestedBy', { requestedBy: '\t' }],
    ['non-string requestedBy', { requestedBy: 42 }],
  ])('rejects %s with [C5:validate] INPUT_INVALID', (_name, overrides) => {
    expectC5Error(() => createWaiverRequest(requestInput(overrides)), 'validate', 'INPUT_INVALID');
  });
  it.each([['not-a-date'], [''], ['2026-13-40T00:00:00Z'], ['2026-12-20T06:30:00+02:00']])(
    'rejects nowIso %j with [C5:validate] NOW_ISO_INVALID',
    (nowIso) => {
      expectC5Error(() => createWaiverRequest(requestInput({ nowIso })), 'validate', 'NOW_ISO_INVALID');
    },
  );
  it('rejects a non-object input', () => {
    expectC5Error(() => createWaiverRequest(null as never), 'validate', 'INPUT_INVALID');
  });
});

describe('C5 approveWaiverRequest: happy path', () => {
  it('approves a PENDING waiver by a distinct SAFETY_OFFICER with exact expiresAtIso', () => {
    const record = approveWaiverRequest(approveInput());
    expect(record.status).toBe('APPROVED');
    expect(record.approvedBy).toBe('FIXTURE:safety-officer-1');
    expect(record.expiresAtIso).toBe('2026-12-20T08:00:00Z');
    expect(record.createdAtIso).toBe(waiverFixture.createdAtIso);
    expect(record.requestedBy).toBe('FIXTURE:op-1');
    expect(record.waiverId).toBe(waiverFixture.waiverId);
    expect(WaiverRecordSchema.safeParse(record).success).toBe(true);
  });
  it.each([
    [15, '2026-12-20T07:15:00Z'],
    [240, '2026-12-20T11:00:00Z'],
    [90, '2026-12-20T08:30:00Z'],
  ])('duration %i minutes yields expiresAtIso %s', (durationMinutes, expected) => {
    expect(approveWaiverRequest(approveInput({ durationMinutes })).expiresAtIso).toBe(expected);
  });
  it('crosses a day boundary correctly', () => {
    const record = approveWaiverRequest(approveInput({ nowIso: '2026-12-20T23:50:00Z', durationMinutes: 30 }));
    expect(record.expiresAtIso).toBe('2026-12-21T00:20:00Z');
  });
  it('accepts a SAFETY_OFFICER among several roles', () => {
    expect(approveWaiverRequest(approveInput({ approverRoles: ['LINE_OPERATOR', 'SAFETY_OFFICER'] })).status).toBe('APPROVED');
  });
  it('does not read the wall clock', () => {
    const spy = vi.spyOn(Date, 'now').mockImplementation(() => {
      throw new Error('Date.now must not be called');
    });
    expect(() => approveWaiverRequest(approveInput())).not.toThrow();
    spy.mockRestore();
  });
  it('round-trips a record produced by createWaiverRequest', () => {
    const created = createWaiverRequest(requestInput());
    const approved = approveWaiverRequest(approveInput({ waiver: created }));
    expect(approved.status).toBe('APPROVED');
    expect(approved.createdAtIso).toBe(NOW);
  });
});

describe('C5 approveWaiverRequest: failure cases', () => {
  it('blocks self-approval with [C5:self-approval] SELF_APPROVAL', () => {
    expectC5Error(() => approveWaiverRequest(approveInput({ approverId: 'FIXTURE:op-1' })), 'self-approval', 'SELF_APPROVAL');
  });
  it('blocks self-approval even when the requester holds SAFETY_OFFICER', () => {
    expectC5Error(
      () => approveWaiverRequest(approveInput({ approverId: 'FIXTURE:op-1', approverRoles: ['SAFETY_OFFICER'] })),
      'self-approval',
      'SELF_APPROVAL',
    );
  });
  it('blocks whitespace-padded self-approval', () => {
    expectC5Error(() => approveWaiverRequest(approveInput({ approverId: '  FIXTURE:op-1\t' })), 'self-approval', 'SELF_APPROVAL');
  });
  it('reports self-approval (not unauthorized) when both apply', () => {
    expectC5Error(() => approveWaiverRequest(approveInput({ approverId: 'FIXTURE:op-1', approverRoles: [] })), 'self-approval', 'SELF_APPROVAL');
  });
  it.each([[[]], [['LINE_OPERATOR']], [['safety_officer']], [['SAFETY_OFFICER_ASSISTANT']]])(
    'rejects roles %j with [C5:unauthorized] ROLE_REQUIRED',
    (approverRoles) => {
      expectC5Error(() => approveWaiverRequest(approveInput({ approverRoles })), 'unauthorized', 'ROLE_REQUIRED');
    },
  );
  it.each([['APPROVED'], ['REJECTED'], ['EXPIRED']])('refuses to approve a %s waiver with [C5:state] WAIVER_NOT_PENDING', (status) => {
    const waiver = pending({ status, approvedBy: status === 'APPROVED' ? 'FIXTURE:safety-officer-9' : null });
    expectC5Error(() => approveWaiverRequest(approveInput({ waiver })), 'state', 'WAIVER_NOT_PENDING');
  });
  it.each([[0], [-30], [14], [241], [9999], [Number.NaN], [Number.POSITIVE_INFINITY], [Number.NEGATIVE_INFINITY], [30.5], [15.0001]])(
    'rejects durationMinutes %s with [C5:duration] DURATION_INVALID',
    (durationMinutes) => {
      expectC5Error(() => approveWaiverRequest(approveInput({ durationMinutes })), 'duration', 'DURATION_INVALID');
    },
  );
  it('rejects a non-number durationMinutes', () => {
    expectC5Error(() => approveWaiverRequest(approveInput({ durationMinutes: '60' })), 'duration', 'DURATION_INVALID');
  });
  it.each([
    ['null waiver', null],
    ['string waiver', 'waiver'],
    ['waiver missing fields', { waiverId: 'FIXTURE:WVR-01' }],
    ['waiver with extra key', pending({ extra: 1 })],
    ['waiver with short reason', pending({ reason: 'short' })],
  ])('rejects %s with [C5:validate] INPUT_INVALID', (_name, waiver) => {
    expectC5Error(() => approveWaiverRequest(approveInput({ waiver })), 'validate', 'INPUT_INVALID');
  });
  it.each([
    ['blank approverId', { approverId: '  ' }],
    ['empty approverId', { approverId: '' }],
    ['non-array approverRoles', { approverRoles: 'SAFETY_OFFICER' }],
    ['non-string role entry', { approverRoles: [1] }],
  ])('rejects %s with [C5:validate] INPUT_INVALID', (_name, overrides) => {
    expectC5Error(() => approveWaiverRequest(approveInput(overrides)), 'validate', 'INPUT_INVALID');
  });
  it.each([['not-a-date'], [''], ['2026-02-30T00:00:00Z']])('rejects nowIso %j with [C5:validate] NOW_ISO_INVALID', (nowIso) => {
    expectC5Error(() => approveWaiverRequest(approveInput({ nowIso })), 'validate', 'NOW_ISO_INVALID');
  });
});
