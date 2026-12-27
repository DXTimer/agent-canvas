import { FormLayout } from "@astryxdesign/core/FormLayout";
import { Selector } from "@astryxdesign/core/Selector";
import { TextInput } from "@astryxdesign/core/TextInput";
import type { ClaudeProfileFields as Fields } from "./claude-profile-ui-model";

export function ClaudeProfileFields({
  value,
  onChange,
}: {
  value: Fields;
  onChange: (value: Fields) => void;
}) {
  return (
    <FormLayout>
      <TextInput
        label="Claude config directory"
        value={value.homePath}
        width="100%"
        description="Blank preserves the login from the host, workspace, and advanced settings. Use a separate directory for each isolated account. Paths are resolved on the execution host."
        placeholder="~/.claude-personal"
        onChange={(homePath) => onChange({ ...value, homePath })}
      />
      <TextInput
        label="Claude executable"
        value={value.command}
        width="100%"
        description="Optional executable path on the execution host, without arguments. Blank uses the host default."
        placeholder="claude"
        onChange={(command) => onChange({ ...value, command })}
      />
      <Selector
        label="Authentication intent"
        value={value.authMode}
        width="100%"
        description="Subscription requires a native claude.ai login and rejects conflicting API or cloud settings. Configured preserves intentional overrides."
        options={[
          { value: "subscription", label: "Claude subscription" },
          { value: "configured", label: "Configured authentication (API, cloud, or native)" },
        ]}
        onChange={(authMode) => onChange({ ...value, authMode: authMode as Fields["authMode"] })}
      />
    </FormLayout>
  );
}
