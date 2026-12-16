import { createRoot } from "react-dom/client";
import { installWebKeySource } from "./model/keys.ts";
import { applyTheme } from "./theme.ts";
import { App } from "./ui/App.tsx";

// Before anything can build a provider: keys come from this tab's memory only.
installWebKeySource();
applyTheme();
createRoot(document.getElementById("root")!).render(<App />);
