import { GITHUB_ISSUE_OPENED_EVENT_CONTRACT } from "@agent-canvas/shared";
import {
  GITHUB_PULL_REQUEST_LIFECYCLE_EVENT_CONTRACT,
  GITHUB_PULL_REQUEST_LIFECYCLE_EVENT_CONTRACT_V2,
} from "./github-trigger-adapter";

/** The one production registry passed to every durable workflow trigger store. */
export const WORKFLOW_TRIGGER_EVENT_CONTRACTS = [
  GITHUB_ISSUE_OPENED_EVENT_CONTRACT,
  GITHUB_PULL_REQUEST_LIFECYCLE_EVENT_CONTRACT,
  GITHUB_PULL_REQUEST_LIFECYCLE_EVENT_CONTRACT_V2,
] as const;
