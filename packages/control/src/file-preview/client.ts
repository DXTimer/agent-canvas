import type {
  RequestSourceDerivationRequest,
  SourceDerivationView,
  SourceRevisionContentView,
} from "@agent-canvas/shared";
import { jsonRequest } from "../data/client-request";
import { sourceDerivedResourceContentUrl, sourceRevisionResourceContentUrl } from "./resource-urls";

export const filePreviewApi = {
  contentView: (sourceRevisionId: string) =>
    jsonRequest<SourceRevisionContentView>(
      `/api/source-revisions/${encodeURIComponent(requiredId(sourceRevisionId))}/content`,
      { cache: "no-store" },
    ),
  requestDerivation: (sourceRevisionId: string, request: RequestSourceDerivationRequest) =>
    jsonRequest<SourceDerivationView>(
      `/api/source-revisions/${encodeURIComponent(requiredId(sourceRevisionId))}/derivations`,
      {
        method: "POST",
        body: JSON.stringify(request),
      },
    ),
  derivation: (derivationId: string) =>
    jsonRequest<SourceDerivationView>(
      `/api/source-derivations/${encodeURIComponent(requiredId(derivationId))}`,
      { cache: "no-store" },
    ),
  revisionResourceContentUrl: sourceRevisionResourceContentUrl,
  derivedResourceContentUrl: sourceDerivedResourceContentUrl,
};

function requiredId(value: string) {
  const id = value.trim();
  if (!id) throw new Error("A resource id is required.");
  return id;
}
