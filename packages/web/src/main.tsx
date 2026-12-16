import { createRoot } from "react-dom/client";
import { applyTheme } from "./theme.ts";
import { App } from "./ui/App.tsx";

applyTheme();
createRoot(document.getElementById("root")!).render(<App />);
