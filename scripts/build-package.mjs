import { build, transform } from "esbuild";
import { zipSync, unzipSync } from "fflate";
import { readFile, readdir, mkdir, writeFile, rename } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { Script } from "node:vm";
import assert from "node:assert/strict";

const root = fileURLToPath(new URL("../", import.meta.url));
const pkg = JSON.parse(await readFile(root + "package.json", "utf8"));
const manifest = JSON.parse(await readFile(root + "manifest.json", "utf8"));
assert.equal(pkg.version, manifest.version);
assert.match(pkg.version, /^\d+\.\d+\.\d+$/);
assert.equal(pkg.author, manifest.author);
assert.equal(manifest.applications.zotero.id, "metadata-linter@lzcn");
// Zotero rejects manifests without these fields before checking compatibility.
for (const field of [
  "id",
  "update_url",
  "strict_min_version",
  "strict_max_version",
])
  assert.ok(
    manifest.applications.zotero[field],
    `Missing applications.zotero.${field}`,
  );
assert.equal(
  new URL(manifest.applications.zotero.update_url).protocol,
  "https:",
);
const bundle = await build({
  entryPoints: [root + "src/runtime.ts"],
  bundle: true,
  write: false,
  format: "iife",
  globalName: "MetadataLinter",
  platform: "browser",
  target: "firefox140",
  legalComments: "inline",
});
const files = { "content/runtime.js": bundle.outputFiles[0].contents };
for (const name of [
  "manifest.json",
  "bootstrap.js",
  "LICENSE",
  "THIRD-PARTY-NOTICES",
  "data/conferences.json",
  "data/conference-catalog.json",
])
  files[name] = await readFile(root + name);
for (const name of await readdir(root + "content"))
  files["content/" + name] = await readFile(root + "content/" + name);
for (const [size, name] of Object.entries({
  ...manifest.icons,
  16: "icons/icon-16.png",
  20: "icons/icon-20.png",
})) {
  const png = await readFile(root + name);
  assert.equal(png.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
  assert.equal(png.readUInt32BE(16), Number(size), `${name}: wrong width`);
  assert.equal(png.readUInt32BE(20), Number(size), `${name}: wrong height`);
  files[name] = png;
}
for (const [name, bytes] of Object.entries(files))
  if (name.endsWith(".js"))
    new Script(Buffer.from(bytes).toString("utf8"), { filename: name });
const bytes = zipSync(files, {
  level: 9,
  mtime: new Date("2020-01-01T00:00:00Z"),
});
const unpacked = unzipSync(bytes);
assert.deepEqual(Object.keys(unpacked).sort(), Object.keys(files).sort());
assert.ok(unpacked["content/dialog.xhtml"]);
assert.ok(unpacked["content/ui.css"]);
assert.ok(unpacked["content/preferences.css"]);
assert.ok(unpacked["content/runtime.js"]);
assert.ok(unpacked["data/conferences.json"]);
await mkdir(root + "dist", { recursive: true });
const output = root + "dist/" + pkg.name + ".xpi";
// The WebExtension is loaded by a browser and must not be bundled into the XPI.
const extension = {};
for (const name of (await readdir(root + "browser-extension")).sort()) {
  if (!/^[a-z-]+\.(?:json|html|js)$/.test(name)) continue;
  extension[name] = await readFile(root + "browser-extension/" + name);
  if (name.endsWith(".js"))
    await transform(extension[name].toString(), { sourcefile: name });
}
const webManifest = JSON.parse(extension["manifest.json"].toString());
assert.equal(webManifest.manifest_version, 3);
assert.ok(extension[webManifest.background.service_worker]);
assert.ok(extension["transfer.html"]);
webManifest.icons = {};
for (const size of [16, 48, 96]) {
  const path = "icons/icon-" + size + ".png";
  webManifest.icons[size] = path;
  extension[path] = files[path];
  assert.ok(extension[path]);
}
extension["manifest.json"] = Buffer.from(JSON.stringify(webManifest, null, 2));
const browserZip = zipSync(extension, {
  level: 9,
  mtime: new Date("2020-01-01T00:00:00Z"),
});
const browserOutput = root + "dist/metadata-fixer-browser.zip";
await writeFile(browserOutput + ".tmp", browserZip);
await writeFile(`${output}.tmp`, bytes);
await rename(browserOutput + ".tmp", browserOutput);
await rename(`${output}.tmp`, output);
console.log(`Built dist/${pkg.name}.xpi (${bytes.length} bytes)`);

console.log(
  "Built dist/metadata-fixer-browser.zip (" + browserZip.length + " bytes)",
);
