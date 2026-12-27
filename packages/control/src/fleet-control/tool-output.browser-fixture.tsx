import React from "react";
import { createRoot } from "react-dom/client";
import { ToolOutputViewer } from "./ToolOutputViewer";

createRoot(document.getElementById("root")!).render(
  <ToolOutputViewer
    sessionId="s"
    reference={{
      id: "tool",
      version: 1,
      byteLength: 100000,
      format: "text",
      chunkCount: 8,
      headBytes: 4,
      tailBytes: 4,
    }}
    preview="HEAD … TAIL"
  />,
);
