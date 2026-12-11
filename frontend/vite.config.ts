import react from "@vitejs/plugin-react";
import { defineConfig, loadEnv, type ProxyOptions } from "vite";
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
  const own = loadEnv(mode, ".", "");
  const network = own.VITE_CARDANO_NETWORK || shared.CARDANO_NETWORK || "preprod";

  // Koios answers browsers without CORS headers, so a page cannot call it
  // directly. The dev and preview servers pass ./koios/ on to it instead: the
  // app talks to its own origin, with no key. KOIOS_API_KEY, when set, is
  // added here, on the server side, and never reaches the bundle.
  const koios: ProxyOptions = {
    target: `https://${network === "mainnet" ? "api" : network}.koios.rest`,
    changeOrigin: true,
    rewrite: (path) => path.replace(/^\/koios/, ""),
    configure: (proxy) => {
      proxy.on("proxyReq", (request) => {
        // Mesh sends a placeholder bearer when it is given a URL; Koios's
        // public tier refuses it.
        if (own.KOIOS_API_KEY) request.setHeader("Authorization", `Bearer ${own.KOIOS_API_KEY}`);
        else request.removeHeader("Authorization");
      });
    },
  };

  return {
    base: "./",
    plugins: [react(), nodePolyfills({ globals: { Buffer: true, global: true, process: true } })],
    define: { "import.meta.env.VITE_CARDANO_NETWORK": JSON.stringify(network) },
    resolve: {
      preserveSymlinks: true,
      dedupe: ["@meshsdk/core", "@contracts-library/meshjs", "react", "react-dom"],
    },
    server: { proxy: { "/koios": koios } },
    preview: { proxy: { "/koios": koios } },
    build: { target: "es2022", chunkSizeWarningLimit: 8000 },
    optimizeDeps: {
      exclude: ["moonrocks-off-chain"],
      esbuildOptions: { target: "es2022" },
    },
  };
});
