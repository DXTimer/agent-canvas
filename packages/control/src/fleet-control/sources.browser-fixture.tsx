import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import "@astryxdesign/core/reset.css";
import "@astryxdesign/core/astryx.css";
import { VStack } from "@astryxdesign/core/Stack";
import { renderSourceBrowserView } from "./SourceBrowserView";

// The workspace owns the open source through the URL; this fixture does the same.
function App() {
  const [sourceId, setSourceId] = useState(
    () => new URL(window.location.href).searchParams.get("sourceId") ?? "",
  );
  const [settings, setSettings] = useState("");
  useEffect(() => {
    const url = new URL(window.location.href);
    if (sourceId) url.searchParams.set("sourceId", sourceId);
    else url.searchParams.delete("sourceId");
    window.history.replaceState(null, "", url);
  }, [sourceId]);
  return (
    <VStack height="100dvh" gap={0} data-opened-settings={settings}>
      {renderSourceBrowserView({
        sourceId,
        onSelectSource: setSourceId,
        onOpenSettings: setSettings,
      })}
    </VStack>
  );
}
createRoot(document.getElementById("root")!).render(<App />);
