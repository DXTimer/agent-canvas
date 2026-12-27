import React from "react";
import { createRoot } from "react-dom/client";
import "@astryxdesign/core/reset.css";
import "@astryxdesign/core/astryx.css";
import { MaestroConversation } from "./MaestroConversation";

createRoot(document.getElementById("root")!).render(<MaestroConversation />);
