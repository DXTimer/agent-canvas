const RESOURCE_ID_LIMIT = 1_024;

export function sourceRevisionResourceContentUrl(resourceId: string) {
  return resourceContentUrl("source-revision-resources", resourceId);
}

export function sourceDerivedResourceContentUrl(resourceId: string) {
  return resourceContentUrl("source-derived-resources", resourceId);
}

function resourceContentUrl(
  collection: "source-revision-resources" | "source-derived-resources",
  resourceId: string,
) {
  const id = resourceId.trim();
  if (!id || id.length > RESOURCE_ID_LIMIT || /[\0-\x1f\x7f]/.test(id)) {
    throw new Error("A valid resource id is required.");
  }
  return `/api/${collection}/${encodeURIComponent(id)}/content`;
}

export function isResourceAddressedContentUrl(value: string) {
  return (
    /^\/api\/source-revision-resources\/[^/]+\/content$/.test(value) ||
    /^\/api\/source-derived-resources\/[^/]+\/content$/.test(value)
  );
}
