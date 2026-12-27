import type { AutomationSchedule } from "@agent-canvas/shared";
import { validateAutomationSchedule as validate } from "@agent-canvas/shared/automation-schedule";
import { httpError } from "../http";

export {
  nextAutomationOccurrence,
  latestAutomationOccurrence,
} from "@agent-canvas/shared/automation-schedule";

export function validateAutomationSchedule(schedule: AutomationSchedule) {
  try {
    validate(schedule);
  } catch (error) {
    throw httpError(400, error instanceof Error ? error.message : String(error));
  }
}
