import type { WorkflowScriptCredential } from "@agent-canvas/shared";
import type { createIntegrationBindingSecretAccess } from "../integrations/fulfillment";

export function createWorkflowScriptCredentialResolver(input: {
  bindings: ReturnType<typeof createIntegrationBindingSecretAccess>;
  hostId: string;
  now: () => string;
}) {
  return async (reference: WorkflowScriptCredential) => {
    const assertBinding = () => {
      if (!reference.bindingId)
        throw new Error(
          "Connect this script's integration before execution; its credential requirement has no binding.",
        );
      const binding = input.bindings.getBinding(reference.bindingId);
      if (
        !binding ||
        binding.integrationInstanceId !== reference.integrationId ||
        binding.hostId !== input.hostId ||
        binding.state !== "active" ||
        (binding.expiresAt && binding.expiresAt <= input.now())
      )
        throw new Error("The declared script credential binding is unavailable on this daemon.");
      return binding;
    };
    const before = assertBinding();
    const fields = await input.bindings.readBindingSecret(before.id);
    // A remote lookup may outlive revocation or rotation. Never deliver the old value afterward.
    const after = assertBinding();
    if (after.updatedAt !== before.updatedAt)
      throw new Error("The declared script credential binding changed during lookup.");
    const value = fields[reference.field];
    if (!value) throw new Error("The declared script credential field is unavailable.");
    return value;
  };
}
