import { delegateProfiles as profiles, SPECIALIST_CONTRACTS, SPECIALIST_INPUT_NAME, MAX_SPECIALIST_INPUTS } from "../specialist_profiles.js";

const specialists = Object.values(SPECIALIST_CONTRACTS);
const inputFields = Object.fromEntries(specialists.flatMap(({ inputRequirements }) =>
  inputRequirements.map(key => [key, { type: "string", maxLength: 2000, pattern: "\\S" }])));
const requirements = specialists.map(c => c.role + ": " + c.inputRequirements.join(", ")).join("; ");
import type { CanonicalCapability } from "../capabilities.js";

export const taskCompletedCapability: CanonicalCapability = {
  "id": "orchestrate_exit",
  "modelToolName": "task_completed",
  "category": "orchestration",
  "mutating": false,
  "effect": "internal",
  "sideEffectContract": "Conclude task execution with final summary and verification check",
  "backend": "ts_native",
  "toolDefinition": {
    "type": "function",
    "function": {
      "name": "task_completed",
      "description": "Signal that the overall task is finished and report a short final summary of the changes.",
      "parameters": {
        "type": "object",
        "properties": {
          "summary": {
            "type": "string",
            "description": "Short summary (2-4 sentences): what changed and how it was checked."
          },
          "notes": {
            "type": "string",
            "description": "Any instructions, follow-up recommendations, or verification steps."
          }
        },
        "required": [
          "summary"
        ]
      }
    }
  }
};

export const spawnSubagentCapability: CanonicalCapability = {
  "id": "orchestrate_sub",
  "modelToolName": "spawn_subagent",
  "category": "orchestration",
  "mutating": false,
  "effect": "delegate",
  "sideEffectContract": "Spawn isolated child agent to investigate or execute subtask",
  "backend": "ts_native",
  "toolDefinition": {
    "type": "function",
    "function": {
      "name": "spawn_subagent",
      description: "Delegate one objective to an isolated subagent. Profiles: " + profiles.join(", ") +
        ". Required inputs by specialist (nonblank strings): " + requirements +
        ". Other inputs optional. semantic_explorer defaults to prompt and current directory. security_reviewer may omit unified_diff for a small tracked workspace diff and authorized_scope for an authorized workspace root. Supply both if uncertain. Inputs never grant authority.",
      parameters: {
        type: "object", additionalProperties: false, required: ["prompt"],
        properties: {
          prompt: { type: "string", maxLength: 8000, description: "Specific objective or question." },
          profile: { type: "string", enum: profiles, description: "Defaults to semantic_explorer." },
          inputs: {
            type: "object", properties: inputFields, maxProperties: MAX_SPECIALIST_INPUTS,
            propertyNames: { pattern: SPECIALIST_INPUT_NAME.source },
            additionalProperties: { type: "string", maxLength: 2000 },
            description: "Up to 16 named strings, at most 2000 characters each. " + requirements,
          }
        },
        allOf: specialists.map(({role, inputRequirements}) => ({
          if: { required: ["profile"], properties: { profile: { const: role } } },
          then: {
            description: "Effective inputs: " + inputRequirements.join(", "),
            ...(role === "security_reviewer" || role === "semantic_explorer" ? {}
              : { required: ["inputs"], properties: { inputs: { required: inputRequirements } } }),
          },
        })),
      }
    }
  }
};

export const updatePlanCapability: CanonicalCapability = {
  "id": "orchestrate_plan",
  "modelToolName": "update_plan",
  "category": "orchestration",
  "mutating": true,
  "effect": "internal",
  "changesWorkspace": false,
  "sideEffectContract": "Update task phases and execution roadmap",
  "backend": "ts_native",
  "toolDefinition": {
    "type": "function",
    "function": {
      "name": "update_plan",
      "description": "Create or update the task's plan: a short checklist, one item per phase, each a few words.",
      "parameters": {
        "type": "object",
        "properties": {
          "phases": {
            "type": "array",
            "items": {
              "type": "object",
              "properties": {
                "name": {
                  "type": "string",
                  "description": "The item, in a few words."
                },
                "status": {
                  "type": "string",
                  "enum": [
                    "pending",
                    "in_progress",
                    "completed"
                  ]
                }
              },
              "required": [
                "name",
                "status"
              ]
            },
            "description": "Checklist items in order."
          }
        },
        "required": [
          "phases"
        ]
      }
    }
  }
};
