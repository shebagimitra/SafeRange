/**
 * Wire types for the dashboard resolvers. Domain types come from the shared Zod contracts
 * (type-only imports, nothing from src/ is bundled).
 */
import type { IndustryPreset, PresetId, SimulatedEvent } from '../../../src/contracts/sandbox';
import type { ReadinessReport } from '../../../src/contracts/readiness';

import type { ShiftRecord } from '../../../src/contracts/shift';
import type { ValidationDecision } from '../../../src/contracts/validation';
import type { WaiverRecord } from '../../../src/contracts/waiver';
import type { CustomScenarioInput } from '../../../src/handlers/resolvers';
export type { CustomScenarioInput, IndustryPreset, PresetId, SimulatedEvent, ReadinessReport, ShiftRecord, ValidationDecision, WaiverRecord };

export interface DashboardState {
  preset: IndustryPreset;
  lastReadiness: ReadinessReport | null;
  waivers: WaiverRecord[];
  /** Custom plant fields (see src/handlers/resolvers.ts DashboardState). */
  isCustomActive?: boolean;
  hasCustomScenario?: boolean;
  customStepTitles?: Record<string, string>;
  customFacilityName?: string;
  customInput?: CustomScenarioInput;
  /** Rovo-staged draft waiting for human approval. */
  stagedDraft?: StagedDraft;
}
/** A custom plant draft staged by the Rovo action stage-custom-draft. */
export interface StagedDraft {
  draft: CustomScenarioInput;
  stagedAtIso: string;
  source: 'ROVO';
}

export interface HeartbeatAuditSummary {
  message: string;
  /** https link of the published Confluence Daily Report (added by the resolver entrypoint, absent when none was published). */
  publishedUrl?: string;
}
/** Jira identity of the signed-in user, resolved server-side by the getCurrentActor resolver. */
export interface CurrentActor {
  accountId: string;
  displayName: string;
  groups: string[];
  isSafetyOfficer: boolean;
}
/** LIVE_JIRA: the backend resolves the actor from Jira and ignores client identity/roles. DEMO_ACTOR (default): payload identity is used as sent. */
export type ActorMode = 'LIVE_JIRA' | 'DEMO_ACTOR';

/** Payload of the logStepCheck resolver (src/handlers/resolvers.ts LogStepPayloadSchema): all keys required, no extras. */
export interface LogStepPayload {
  shiftId: string;
  stepId: string;
  operatorId: string;
  sensorValue: number | null;
}

/** Response of the logStepCheck resolver: the updated shift, as stored at shift:<shiftId>. */
export type LogStepResponse = ShiftRecord;

/** Payload of the requestWaiver resolver (C8 RequestWaiverPayloadSchema): all keys required, no extras. */
export interface RequestWaiverPayload {
  shiftId: string;
  stepId: string;
  reason: string;
  requestedBy: string;
  actorMode?: ActorMode;
}
/** Payload of the approveWaiver resolver (C8 ApproveWaiverPayloadSchema): all keys required, no extras. */
export interface ApproveWaiverPayload {
  shiftId: string;
  waiverId: string;
  approverId: string;
  approverRoles: string[];
  durationMinutes: number;
  actorMode?: ActorMode;
}
/** Payload of acknowledgeDriftHold. LIVE_JIRA: the backend ignores reviewerId and reviewerRoles and resolves the Jira user itself. */
export interface DriftHoldPayload {
  shiftId: string;
  reviewerId: string;
  reviewerRoles: string[];
  reason: string;
  actorMode?: ActorMode;
}
/** Payload of clearEquipmentHold. LIVE_JIRA: the backend ignores reviewerId and reviewerRoles and resolves the Jira user itself. */
export interface EquipmentHoldPayload {
  shiftId: string;
  assetId: string;
  reviewerId: string;
  reviewerRoles: string[];
  reason: string;
  actorMode?: ActorMode;
}
/** Response of the syncSopToConfluence resolver: the published (created or updated) SOP page. */
export interface SopSyncResult {
  pageId: string;
  url: string;
  title: string;
}
/** Resolver names and their request/response shapes. VERIFY against C8 (Blueprint 6.3). */
export interface ResolverMap {
  getDashboardState: { req: undefined; res: DashboardState };
  getCurrentActor: { req: undefined; res: CurrentActor };
  runReadinessCheck: { req: { shiftId: string; assetId: string }; res: ReadinessReport };
  loadDemoPreset: { req: { presetId: PresetId }; res: DashboardState };
  loadCleanBaseline: { req: { presetId?: PresetId } | undefined; res: DashboardState };
  logStepCheck: { req: LogStepPayload; res: LogStepResponse };
  injectSimulatedEvent: { req: { event: SimulatedEvent }; res: DashboardState };
  triggerHeartbeatAudit: { req: { assetId: string }; res: HeartbeatAuditSummary };
  requestWaiver: { req: RequestWaiverPayload; res: WaiverRecord };
  approveWaiver: { req: ApproveWaiverPayload; res: WaiverRecord };
  checkWorkflowGate: { req: { shiftId: string }; res: ValidationDecision };
  acknowledgeLatestSop: { req: { shiftId: string }; res: DashboardState };
  acknowledgeDriftHold: { req: DriftHoldPayload; res: ReadinessReport };
  clearEquipmentHold: { req: EquipmentHoldPayload; res: ReadinessReport };
  saveCustomScenario: { req: CustomScenarioInput; res: DashboardState };
  loadCustomScenario: { req: undefined; res: DashboardState };
  getStagedDraft: { req: undefined; res: StagedDraft | null };
  dismissStagedDraft: { req: undefined; res: { cleared: true } };
  syncSopToConfluence: { req: undefined; res: SopSyncResult };
}
export type ResolverName = keyof ResolverMap;
