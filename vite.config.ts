import { execSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Plugin } from "vite";
import { defineConfig } from "vite";

const PROD_CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' blob: data:",
  "media-src 'self' blob: mediastream:",
  "connect-src 'none'",
  "font-src 'self' data:",
  "worker-src 'self' blob:",
  "manifest-src 'self'",
  "form-action 'none'",
  "base-uri 'self'",
].join("; ");

function collectFiles(
  dir: string,
  rootDir: string,
  out: string[] = [],
): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectFiles(fullPath, rootDir, out);
    } else if (entry.isFile()) {
      const rel = path.relative(rootDir, fullPath).split(path.sep).join("/");
      if (rel === "sw.js" || rel === ".nojekyll" || rel.endsWith(".map"))
        continue;
      out.push("./" + rel);
    }
  }
  return out;
}

function injectProdCspPlugin(): Plugin {
  return {
    name: "nearwave-prod-csp",
    apply: "build",
    transformIndexHtml(html) {
      const metaTag = `<meta http-equiv="Content-Security-Policy" content="${PROD_CSP}">`;
      return html.replace("<head>", `<head>\n    ${metaTag}`);
    },
  };
}

function generateCacheOnlySwPlugin(): Plugin {
  let outDir = "dist";
  return {
    name: "nearwave-cache-only-sw",
    apply: "build",
    configResolved(config) {
      outDir = path.resolve(config.root, config.build.outDir);
    },
    closeBundle() {
      if (!fs.existsSync(outDir)) return;
      const files = collectFiles(outDir, outDir).sort();
      const precacheUrls = Array.from(new Set(["./", ...files]));

      const hash = createHash("sha256");
      for (const rel of files) {
        const clean = rel.replace(/^\.\//, "");
        const full = path.join(outDir, clean);
        hash.update(rel);
        hash.update(fs.readFileSync(full));
      }
      const cacheVersion = hash.digest("hex").slice(0, 12);

      const swSource = `/* NearWave Cache-Only Service Worker (build ${cacheVersion}) */
const CACHE_NAME = 'nearwave-v1-${cacheVersion}';
const PRECACHE_URLS = ${JSON.stringify(precacheUrls, null, 2)};

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then(async (cache) => {
      const scopeUrl = self.registration.scope;
      await Promise.all(
        PRECACHE_URLS.map(async (rel) => {
          const absUrl = new URL(rel, scopeUrl).href;
          const resp = await fetch(absUrl, { cache: 'reload' });
          if (!resp.ok) throw new Error('Precache failed: ' + absUrl);
          await cache.put(absUrl, resp);
        })
      );
    }).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    ).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  if (event.request.method !== 'GET') {
    event.respondWith(new Response('Offline only', { status: 503 }));
    return;
  }

  const reqUrl = new URL(event.request.url);
  if (reqUrl.origin !== self.location.origin) {
    event.respondWith(new Response('External requests disabled', { status: 503 }));
    return;
  }

  event.respondWith(
    caches.open(CACHE_NAME).then(async (cache) => {
      const matchOpts = { ignoreSearch: true, ignoreVary: true };
      const direct = await cache.match(event.request.url, matchOpts);
      if (direct) return direct;

      if (event.request.mode === 'navigate') {
        const idxUrl = new URL('./index.html', self.registration.scope).href;
        const rootUrl = new URL('./', self.registration.scope).href;
        const fallback =
          (await cache.match(idxUrl, matchOpts)) ||
          (await cache.match(rootUrl, matchOpts));
        if (fallback) return fallback;
      }

      return new Response('Offline only', { status: 503, statusText: 'Offline only' });
    })
  );
});
`;

      fs.writeFileSync(path.join(outDir, "sw.js"), swSource, "utf8");
    },
  };
}

function resolveBuildId(): string {
  const fromEnv = process.env.GITHUB_SHA;
  if (fromEnv) return fromEnv.slice(0, 7);
  try {
    return execSync("git rev-parse --short HEAD", {
      stdio: ["ignore", "pipe", "ignore"],
    })
      .toString()
      .trim();
  } catch {
    return "dev";
  }
}

export default defineConfig({
  base: "./",
  define: {
    __NW_BUILD__: JSON.stringify(resolveBuildId()),
  },
  plugins: [injectProdCspPlugin(), generateCacheOnlySwPlugin()],
  worker: {
    format: "es",
  },
  build: {
    target: "es2022",
    sourcemap: false,
    assetsInlineLimit: 0,
  },
  test: {
    environment: "node",
    include: ["tests/unit/**/*.test.ts"],
  },
});
