import type { ComponentType } from "react";
import type { RequestSourceDerivationRequest } from "@agent-canvas/shared";
import type { FilePreviewFamily, FilePreviewModel } from "./types";

export type FilePreviewRendererProps = {
  model: FilePreviewModel;
  onRegenerate?: () => void;
  onRequestDerivation?: (request: RequestSourceDerivationRequest) => void;
};

export type FilePreviewRendererComponent = ComponentType<FilePreviewRendererProps>;

export type FilePreviewRendererRegistration = {
  id: string;
  family: FilePreviewFamily;
  component: FilePreviewRendererComponent;
  priority?: number;
  supports?: (model: FilePreviewModel) => boolean;
};

export type FilePreviewRendererRegistry = {
  registrations: readonly FilePreviewRendererRegistration[];
  resolve(model: FilePreviewModel): FilePreviewRendererRegistration | undefined;
};

export function createFilePreviewRendererRegistry(
  registrations: readonly FilePreviewRendererRegistration[],
): FilePreviewRendererRegistry {
  const ids = new Set<string>();
  for (const registration of registrations) {
    const id = registration.id.trim();
    if (!id) throw new Error("Preview renderer ids must not be empty.");
    if (ids.has(id)) throw new Error(`Duplicate preview renderer id: ${id}`);
    ids.add(id);
  }
  const ordered = [...registrations].sort(
    (left, right) =>
      (right.priority ?? 0) - (left.priority ?? 0) || left.id.localeCompare(right.id),
  );
  return Object.freeze({
    registrations: Object.freeze(ordered),
    resolve(model: FilePreviewModel) {
      return ordered.find(
        (registration) =>
          registration.family === model.family && (registration.supports?.(model) ?? true),
      );
    },
  });
}
