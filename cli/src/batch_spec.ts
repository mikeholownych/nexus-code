/** Batch specifications deliberately use the existing `nexus operation` JSON format. */
import { validateOperationSpec, type OperationSpec } from "./operation_cli.js";
import { newOperation, type OperationPolicy, type WorkUnitSpec } from "./core/operation.js";
import type { ResourceDescriptor } from "./core/resources.js";
import type { BoundaryRules } from "./core/boundary_rules.js";

export interface BatchSpecification {
  id?: string;
  objective: string;
  units: WorkUnitSpec[];
  resources?: Array<Partial<ResourceDescriptor> & { id: string; model: string; endpoint?: string }>;
  discoverCatalog?: boolean;
  policy?: Partial<OperationPolicy>;
  git?: { isolate?: boolean; baseRef?: string };
  boundaries?: BoundaryRules;
}

/** The part of a batch id after the `batch-` prefix, or an error naming the rule it breaks. Validation and execution share it. */
export function batchIdSuffix(id: string): string {
  const suffix = id.replace(/^batch-/, "");
  if (!suffix) throw new Error(`batch id '${id}' has nothing after the 'batch-' prefix; add a name (maximum 154 characters) or omit 'id' to have one generated`);
  if (suffix.length > 154) throw new Error(`batch id is ${suffix.length} characters after the 'batch-' prefix (maximum 154 characters); shorten 'id' or omit it to have one generated`);
  return suffix;
}

/**
 * Validates an untrusted batch document using the operation parser and constructor. The constructor owns work-unit
 * invariants such as dependency existence, required/advisory edges, scope normalization and cycle detection; keeping
 * this path on those functions prevents `/batch` from growing a second workflow schema or DAG implementation.
 */
export function validateBatchSpec(spec: unknown): BatchSpecification {
  validateOperationSpec(spec);
  if ((spec as OperationSpec).verificationChecks !== undefined) {
    throw new Error("typed verification checks require an accepted plan");
  }
  const batch = spec as BatchSpecification;
  if (batch.id !== undefined) batchIdSuffix(batch.id);
  // A resource list is provider configuration and is validated by validateOperationSpec; an empty list here keeps
  // validation independent of the current provider and does not perform discovery or inference.
  newOperation(batch.id ?? "batch-validation", batch.objective, batch.units, [], 0, batch.policy);
  return batch;
}
