/**
 * Internal discovery observations for a future execution adapter. This is not
 * the EC-1 wire schema. Eligibility never authorizes a tool call or reserves
 * capacity. The authenticated transport and canonical authority gate must
 * independently establish identity and permission before any dispatch.
 */
export interface ExecutionResources {
  cpu: number;
  memoryBytes: number;
  storageBytes: number;
  pids: number;
}

export interface DiscoveryRequirements {
  enabled: boolean;
  /** Identity established by the transport, never copied from the response. */
  authenticatedEndpoint: string;
  expectedEndpoint: string;
  profileDigest: string;
  capability: string;
  nowMs: number;
  requiredGuarantees: readonly string[];
  resources: ExecutionResources;
}

type Rejection = "disabled" | "endpoint" | "invalid" | "stale" | "worker" |
  "profile" | "capability" | "guarantees" | "capacity";

export type DiscoveryAssessment =
  | { eligible: true; workerId: string }
  | { eligible: false; reason: Rejection };

const MAX_OBSERVATION_LIFETIME_MS = 60_000;
const RESOURCE_KEYS = ["cpu", "memoryBytes", "storageBytes", "pids"] as const;
const BASE_GUARANTEES = ["workspace_confinement", "network_policy", "process_cleanup"];

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" &&
    (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null);
}

function identifier(value: unknown): value is string {
  return typeof value === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(value);
}

function digest(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{64}$/.test(value);
}

function integer(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function identifiers(value: unknown): value is string[] {
  return Array.isArray(value) && value.length <= 64 && value.every(identifier) &&
    new Set(value).size === value.length;
}

function resources(value: unknown): value is ExecutionResources {
  return record(value) && Object.keys(value).length === RESOURCE_KEYS.length &&
    RESOURCE_KEYS.every(key => integer(value[key]));
}

/** Assess a bounded, parsed observation against trusted operator requirements. */
export function assessExecutionDiscovery(
  observation: unknown,
  requirements: DiscoveryRequirements,
): DiscoveryAssessment {
  const reject = (reason: Rejection): DiscoveryAssessment => ({ eligible: false, reason });
  if (requirements.enabled !== true) return reject("disabled");
  if (!identifier(requirements.authenticatedEndpoint) || !identifier(requirements.expectedEndpoint) ||
      requirements.authenticatedEndpoint !== requirements.expectedEndpoint) return reject("endpoint");
  if (!digest(requirements.profileDigest) || !identifier(requirements.capability) ||
      !integer(requirements.nowMs) || !identifiers(requirements.requiredGuarantees) ||
      !resources(requirements.resources)) return reject("invalid");

  if (!record(observation) || observation.version !== 1 || !identifier(observation.workerId) ||
      !digest(observation.profileDigest) ||
      !(observation.state === "ready" || observation.state === "drained" || observation.state === "quarantined") ||
      !integer(observation.observedAtMs) || !integer(observation.expiresAtMs) ||
      !identifiers(observation.capabilities) || !identifiers(observation.guarantees) ||
      !resources(observation.available)) return reject("invalid");

  const lifetime = observation.expiresAtMs - observation.observedAtMs;
  if (lifetime <= 0 || lifetime > MAX_OBSERVATION_LIFETIME_MS ||
      requirements.nowMs < observation.observedAtMs || requirements.nowMs >= observation.expiresAtMs) return reject("stale");
  if (observation.state !== "ready") return reject("worker");
  if (observation.profileDigest !== requirements.profileDigest) return reject("profile");
  if (!observation.capabilities.includes(requirements.capability)) return reject("capability");
  const guarantees = observation.guarantees;
  if (![...BASE_GUARANTEES, ...requirements.requiredGuarantees].every(g => guarantees.includes(g))) {
    return reject("guarantees");
  }
  const available = observation.available;
  if (RESOURCE_KEYS.some(key => available[key] < requirements.resources[key])) return reject("capacity");
  return { eligible: true, workerId: observation.workerId };
}
