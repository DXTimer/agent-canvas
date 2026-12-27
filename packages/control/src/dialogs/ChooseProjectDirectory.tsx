import { useState } from "react";
import { Button } from "@astryxdesign/core/Button";
import { Text } from "@astryxdesign/core/Text";
import { isDesktop, platform } from "../platform";

export function ChooseProjectDirectory({ onChange }: { onChange(value: string): void }) {
  const [error, setError] = useState("");
  if (!isDesktop()) return null;
  return (
    <>
      <Button
        label="Choose folder…"
        variant="secondary"
        onClick={() => {
          setError("");
          void platform
            .chooseDirectory()
            .then((path) => {
              if (path) onChange(path);
            })
            .catch((failure) => setError(String(failure)));
        }}
      />
      {error && <Text color="secondary">{error}</Text>}
    </>
  );
}
