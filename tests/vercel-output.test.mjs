import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import test from "node:test";

const output = new URL("../.vercel/output/", import.meta.url);

async function readOutput(path) {
  return readFile(new URL(path, output), "utf8");
}

test("install contract keeps Vercel on platform-selected prebuilt sharp", async () => {
  const [packageJson, lock] = await Promise.all([
    readFile(new URL("../package.json", import.meta.url), "utf8").then(JSON.parse),
    readFile(new URL("../package-lock.json", import.meta.url), "utf8").then(JSON.parse),
  ]);
  assert.equal(packageJson.devDependencies["@cloudflare/vite-plugin"], "1.53.1");
  assert.equal(packageJson.devDependencies.wrangler, "4.125.0");
  assert.equal(packageJson.devDependencies["node-addon-api"], undefined);
  assert.equal(packageJson.devDependencies["node-gyp"], undefined);

  const sharpPaths = Object.entries(lock.packages)
    .filter(([path]) => path.endsWith("/sharp"));
  assert.ok(sharpPaths.length > 0);
  for (const [, sharp] of sharpPaths) {
    assert.equal(sharp.version, "0.35.2");
    assert.equal(sharp.hasInstallScript, undefined);
  }
  const linuxPrebuilds = Object.entries(lock.packages)
    .filter(([path]) => path.endsWith("@img/sharp-linux-x64"));
  assert.ok(linuxPrebuilds.length > 0);
  for (const [, prebuild] of linuxPrebuilds) assert.deepEqual(prebuild.libc, ["glibc"]);
});

test("Vercel output routes the app through Nitro after browser assets", async () => {
  const config = JSON.parse(await readOutput("config.json"));
  assert.equal(config.version, 3);
  assert.equal(config.framework.name, "nitro");
  assert.deepEqual(config.routes.at(-2), { handle: "filesystem" });
  assert.equal(config.routes.at(-1).dest, "/__server");

  const functionUrl = new URL(
    "functions/__server.func/index.mjs",
    output,
  );
  functionUrl.searchParams.set("test", `${process.pid}-${Date.now()}`);
  const { default: app } = await import(functionUrl.href);
  const response = await app.fetch(new Request("https://preview.example/"), {
    waitUntil() {},
  });
  assert.equal(response.status, 200);
  const html = await response.text();
  assert.match(html, /<title>RutBusiness — Tu trabajo, más simple<\/title>/i);
  assert.match(html, /manifest\.webmanifest/);
  assert.match(html, /\/_next\/static\/css\//);
});

test("Vercel output includes critical PWA assets and complete styling", async () => {
  const [manifest, serviceWorker, cssFiles, chunkFiles] = await Promise.all([
    readOutput("static/manifest.webmanifest"),
    readOutput("static/sw.js"),
    readdir(new URL("static/_next/static/css/", output)),
    readdir(new URL("static/_next/static/chunks/", output)),
  ]);
  assert.equal(JSON.parse(manifest).start_url, "/");
  assert.match(serviceWorker, /addEventListener\("fetch"/);

  assert.ok(cssFiles.length > 0, "Vercel output must include generated CSS");
  const css = await readOutput(`static/_next/static/css/${cssFiles[0]}`);
  assert.match(css, /--forest:#123f31/);
  assert.match(css, /\.shell\{/);

  const javascript = (
    await Promise.all(chunkFiles.map((file) => readOutput(`static/_next/static/chunks/${file}`)))
  ).join("\n");
  assert.doesNotMatch(javascript, /127\.0\.0\.1:8080/);
  assert.match(javascript, /Sin servidor de sincronizaci[oó]n configurado/i);
});
