import react from "@vitejs/plugin-react";
import { defineConfig, loadEnv } from "vite";
import { nodePolyfills } from "vite-plugin-node-polyfills";

// The Cardano libraries under Mesh expect a few Node globals (Buffer, process)
// that browsers lack; the polyfill plugin injects shims for them.
//
// The protocol library is linked from ../off-chain (a `file:` dependency):
//   - `preserveSymlinks` keeps it where npm linked it, under node_modules, so
//     it is bundled like any other dependency;
//   - `dedupe` makes it share this app's copy of Mesh, so there is one
//     provider cache and one set of classes;
//   - leaving it out of the dev server's pre-bundling means a rebuild of the
//     library (`just -f ../off-chain/Justfile build`) shows up on reload.
//
// `base: "./"` keeps the build relocatable: the static files in dist/ work
// from any folder of any host.
export default defineConfig(({ mode }) => {
  // The project's shared ../.env names the network (CARDANO_NETWORK); this
  // app's own VITE_CARDANO_NETWORK, when set, wins.
  const shared = loadEnv(mode, "..", "CARDANO_");
  const own = loadEnv(mode, ".", "VITE_");
  const network = own.VITE_CARDANO_NETWORK || shared.CARDANO_NETWORK || "preprod";

  return {
    base: "./",
    plugins: [react(), nodePolyfills({ globals: { Buffer: true, global: true, process: true } })],
    define: { "import.meta.env.VITE_CARDANO_NETWORK": JSON.stringify(network) },
    resolve: {
      preserveSymlinks: true,
      dedupe: ["@meshsdk/core", "@contracts-library/meshjs", "react", "react-dom"],
    },
    build: { target: "es2022", chunkSizeWarningLimit: 8000 },
    optimizeDeps: {
      exclude: ["moonrocks-off-chain"],
      esbuildOptions: { target: "es2022" },
    },
  };
});
