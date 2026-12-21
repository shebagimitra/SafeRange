/**
 * Wire types for the dashboard resolvers. Domain types come from the shared Zod contracts
 * (type-only imports, nothing from src/ is bundled).
 */
import type { IndustryPreset, PresetId, SimulatedEvent } from '../../../src/contracts/sandbox';
import type { ReadinessReport } from '../../../src/contracts/readiness';

export type { IndustryPreset, PresetId, SimulatedEvent, ReadinessReport };

export interface DashboardState {
  preset: IndustryPreset;
  lastReadiness: ReadinessReport | null;
}

export interface HeartbeatAuditSummary {
  message: string;
}

/** Resolver names and their request/response shapes. VERIFY against C8 (Blueprint 6.3). */
export interface ResolverMap {
  getDashboardState: { req: undefined; res: DashboardState };
  runReadinessCheck: { req: { shiftId: string; assetId: string }; res: ReadinessReport };
  loadDemoPreset: { req: { presetId: PresetId }; res: DashboardState };
  injectSimulatedEvent: { req: { event: SimulatedEvent }; res: DashboardState };
  triggerHeartbeatAudit: { req: { assetId: string }; res: HeartbeatAuditSummary };
}
export type ResolverName = keyof ResolverMap;
