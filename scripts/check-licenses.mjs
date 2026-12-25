import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const ALLOWED_LICENSES = new Set(["MIT", "Apache-2.0", "BSD-2-Clause", "BSD-3-Clause", "ISC"]);

/**
 * Validate dependency licenses in a parsed package-lock.json object.
 */
export function validateLockfileLicenses(lock, allowed = ALLOWED_LICENSES) {
  if (!lock || typeof lock !== "object" || Array.isArray(lock)) {
    return {
      ok: false,
      packageCount: 0,
      unknown: [],
      error: "License check failed: package-lock.json root must be a JSON object."
    };
  }
  const packagesObj = lock.packages;
  if (!packagesObj || typeof packagesObj !== "object" || Array.isArray(packagesObj)) {
    return {
      ok: false,
      packageCount: 0,
      unknown: [],
      error: "License check failed: package-lock.json contains no locked packages."
    };
  }
  const packages = Object.entries(packagesObj).filter(([pkgPath]) => pkgPath !== "");
  if (packages.length === 0) {
    return {
      ok: false,
      packageCount: 0,
      unknown: [],
      error: "License check failed: package-lock.json contains no locked packages."
    };
  }

  const unknown = [];
  for (const [pkgPath, metadata] of packages) {
    const license = metadata?.license;
    if (typeof license !== "string" || !license || !allowed.has(license)) {
      unknown.push(`${pkgPath}: ${typeof license === "string" && license ? license : "MISSING"}`);
    }
  }

  if (unknown.length > 0) {
    return {
      ok: false,
      packageCount: packages.length,
      unknown,
      error: "Unsupported or unreviewed dependency licenses found:"
    };
  }

  return {
    ok: true,
    packageCount: packages.length,
    unknown: [],
    error: null
  };
}

const currentFile = path.resolve(fileURLToPath(import.meta.url));
const invokedFile = process.argv[1] ? path.resolve(process.argv[1]) : "";
const isMain =
  process.platform === "win32"
    ? currentFile.toLowerCase() === invokedFile.toLowerCase()
    : currentFile === invokedFile;

if (isMain) {
  const lockPath = process.argv[2]
    ? path.resolve(process.argv[2])
    : new URL("../package-lock.json", import.meta.url);
  const lock = JSON.parse(await readFile(lockPath, "utf8"));
  const result = validateLockfileLicenses(lock);

  if (!result.ok) {
    console.error(result.error);
    if (result.unknown.length > 0) {
      console.error(result.unknown.join("\n"));
    }
    process.exit(1);
  }

  console.log(`License check passed: ${result.packageCount} locked packages reviewed.`);
}
