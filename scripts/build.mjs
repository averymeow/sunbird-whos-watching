// Bundles src/whos-watching.ts into the single-file Sunbird custom plugin files.
//
// Sunbird reads its header from the leading `// @key value` lines of the bundle,
// so those lines are lifted from the top of the source and placed above esbuild's
// output as a banner.
//
// Variants (every variant is written when no variant is named):
//   native     -> whos-watching.js             declares `native`; can load the avatar-row DLL
//   no-native  -> whos-watching-no-native.js   no `native` permission; the DLL loader is not bundled
//
// Usage: node scripts/build.mjs [native] [no-native]

import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";
import * as esbuild from "esbuild";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const entry = path.join(root, "src", "whos-watching.ts");

const VARIANTS = {
  native: { output: "whos-watching.js", native: true },
  "no-native": { output: "whos-watching-no-native.js", native: false },
};

const requested = process.argv.slice(2);
for (const name of requested) {
  if (!(name in VARIANTS)) {
    throw new Error(`unknown variant "${name}" (expected: ${Object.keys(VARIANTS).join(", ")})`);
  }
}
const names = requested.length > 0 ? requested : Object.keys(VARIANTS);

const source = await readFile(entry, "utf8");
const sourceHeader = [];
for (const line of source.split("\n")) {
  if (line.startsWith("// @")) sourceHeader.push(line.trimEnd());
  else if (sourceHeader.length > 0) break;
}
if (sourceHeader.length === 0) throw new Error("src/whos-watching.ts has no // @ header lines");

/** The banner for a variant: `no-native` drops the `native` token from `@permissions`. */
function headerFor(native) {
  if (native) return sourceHeader.slice();
  return sourceHeader.map((line) => {
    if (!line.startsWith("// @permissions")) return line;
    const tokens = line
      .slice("// @permissions".length)
      .trim()
      .split(/\s+/)
      .filter((token) => token && token !== "native");
    return tokens.length > 0 ? `// @permissions ${tokens.join(" ")}` : "// @permissions";
  });
}

/**
 * For the no-native copy: blank NATIVE_LIBRARY_URL and NATIVE_LIBRARY_SHA256 while
 * loading the source, so the bundle never contains the DLL's URL or hash (the
 * loader is removed anyway; blanking them also lets esbuild drop the constants).
 */
const blankLibraryConstants = {
  name: "blank-library-constants",
  setup(build) {
    build.onLoad({ filter: /whos-watching\.ts$/ }, async (args) => {
      const text = await readFile(args.path, "utf8");
      const contents = text.replace(
        /^(\s*const NATIVE_LIBRARY_(?:URL|SHA256)\b[^=]*?=)[^;]*;/gm,
        '$1 "";',
      );
      if (contents === text) throw new Error("NATIVE_LIBRARY_URL / NATIVE_LIBRARY_SHA256 not found to blank");
      return { contents, loader: "ts" };
    });
  },
};

for (const name of names) {
  const variant = VARIANTS[name];
  const header = headerFor(variant.native);
  const output = path.join(root, variant.output);

  const result = await esbuild.build({
    entryPoints: [entry],
    outfile: output,
    bundle: true,
    format: "iife",
    target: "es2023",
    platform: "neutral",
    charset: "utf8",
    legalComments: "none",
    banner: { js: header.join("\n") },
    define: { __WW_NATIVE__: variant.native ? "true" : "false" },
    // In the no-native copy, fold the build-time switch and drop the branches it
    // disables (the whole native-library loader). Identifiers are not renamed.
    // The native build is left unfolded so NATIVE_LIBRARY_URL and
    // NATIVE_LIBRARY_SHA256 stay editable in the built file.
    minifySyntax: !variant.native,
    plugins: variant.native ? [] : [blankLibraryConstants],
    logLevel: "warning",
    metafile: true,
  });

  for (const [file, info] of Object.entries(result.metafile.outputs)) {
    if (info.imports.length > 0 || info.exports.length > 0) {
      throw new Error(`${file} is not self-contained (imports/exports present)`);
    }
  }

  const built = await readFile(output, "utf8");
  if (!built.startsWith(header[0])) throw new Error("banner is not at the top of the bundle");
  const permissions = (built.split("\n").find((line) => line.startsWith("// @permissions")) ?? "")
    .replace("// @permissions", "")
    .trim();
  console.log(`built ${variant.output} (${built.length} bytes, permissions: ${permissions})`);
}
