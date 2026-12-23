import { createRoot } from "react-dom/client";
import { installWebKeySource } from "./model/keys.ts";
import { loadFont } from "./font.ts";
import { applyTheme } from "./theme.ts";
import { App } from "./ui/App.tsx";
import { Privacy } from "./ui/Privacy.tsx";

// Before anything can build a provider: keys come from this tab's memory only.
installWebKeySource();
applyTheme();
loadFont();
createRoot(document.getElementById("root")!).render(
  // The one page besides the app; it links open it in a new tab, since leaving the app forgets its keys.
  /^\/privacy\/?$/.test(location.pathname) ? <Privacy /> : <App />,
);
