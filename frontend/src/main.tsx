import { hasBundledBlueprint } from "moonrocks-off-chain";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import { App } from "./App.js";
import { StoreProvider } from "./store.js";
import "./styles.css";

// The validators reach the app through the off-chain library, which bundles
// the blueprint when it is built. No blueprint, no protocol: say so.
createRoot(document.getElementById("root")!).render(
  <StrictMode>
    {hasBundledBlueprint() ? (
      <StoreProvider>
        <App />
      </StoreProvider>
    ) : (
      <div className="state">
        <p>
          This build has no validators: <code>blueprint/plutus.json</code> was missing when the
          off-chain library was built.
        </p>
        <p className="muted">
          Run <code>just build</code> at the top of the project, then start the app again.
        </p>
      </div>
    )}
  </StrictMode>,
);
