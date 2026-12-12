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

  // The app reads the chain through its own origin: the dev and preview
  // servers pass ./chain/ on to a provider, and add the key you supply here,
  // on the server side, so it never reaches the bundle. Which provider:
  //
  //   BLOCKFROST_PROJECT_ID   Blockfrost
  //   DEMETER_API_KEY         Demeter's Blockfrost-compatible API
  //   (neither)               Koios's public tier, which needs no key and
  //                           sends browsers no CORS headers, hence the detour
  const blockfrost = (own.BLOCKFROST_PROJECT_ID ?? "").trim();
  const demeter = (own.DEMETER_API_KEY ?? "").trim();
  const koios = (own.KOIOS_API_KEY ?? "").trim();

  const forward = (target: string, base: string, headers: Record<string, string>): ProxyOptions => ({
    target,
    changeOrigin: true,
    rewrite: (path) => path.replace(/^\/chain/, base),
    configure: (proxy) => {
      proxy.on("proxyReq", (request) => {
        // Mesh sends a placeholder bearer when it is given a URL; Koios's
        // public tier refuses it.
        request.removeHeader("Authorization");
        for (const [name, value] of Object.entries(headers)) request.setHeader(name, value);
      });
    },
  });

  let dialect: "blockfrost" | "koios";
  let chain: ProxyOptions;
  if (blockfrost !== "") {
    dialect = "blockfrost";
    chain = forward(`https://cardano-${network}.blockfrost.io`, "/api/v0", { project_id: blockfrost });
  } else if (demeter !== "") {
    dialect = "blockfrost";
    chain = forward(`https://cardano-${network}.blockfrost-m1.demeter.run`, "/api/v0", {
      "dmtr-api-key": demeter,
    });
  } else {
    dialect = "koios";
    chain = forward(
      `https://${network === "mainnet" ? "api" : network}.koios.rest`,
      "/api/v1",
      koios !== "" ? { Authorization: `Bearer ${koios}` } : {},
    );
  }

  return {
    base: "./",
    plugins: [react(), nodePolyfills({ globals: { Buffer: true, global: true, process: true } })],
    define: {
      "import.meta.env.VITE_CARDANO_NETWORK": JSON.stringify(network),
      // Which API ./chain/ speaks. A VITE_CHAIN_DIALECT of your own wins, for a
      // static host whose reverse proxy differs from this server's.
      "import.meta.env.VITE_CHAIN_DIALECT": JSON.stringify(own.VITE_CHAIN_DIALECT || dialect),
    },
    resolve: {
      preserveSymlinks: true,
      dedupe: ["@meshsdk/core", "@contracts-library/meshjs", "react", "react-dom"],
    },
    server: { proxy: { "/chain": chain } },
    preview: { proxy: { "/chain": chain } },
    build: { target: "es2022", chunkSizeWarningLimit: 8000 },
    optimizeDeps: {
      exclude: ["moonrocks-off-chain"],
      esbuildOptions: { target: "es2022" },
    },
  };
});
