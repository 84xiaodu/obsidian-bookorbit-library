const fs = require("node:fs");
const path = require("node:path");

const SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

function nextVersion(current, arg) {
  const match = SEMVER_RE.exec(current);
  if (!match) throw new Error(`Invalid current version in manifest.json: ${current}`);
  let [major, minor, patch] = match.slice(1).map(Number);
  if (!arg || arg === "sync" || arg === "none") return current;
  if (arg === "patch") return `${major}.${minor}.${patch + 1}`;
  if (arg === "minor") return `${major}.${minor + 1}.0`;
  if (arg === "major") return `${major + 1}.0.0`;
  if (SEMVER_RE.test(arg)) return arg;
  throw new Error(`Unsupported version argument "${arg}". Expected patch, minor, major, sync, or x.y.z.`);
}

function syncVersionFiles(rootDir, arg) {
  const manifestPath = path.join(rootDir, "manifest.json");
  const versionsPath = path.join(rootDir, "versions.json");
  const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
  const target = nextVersion(manifest.version, arg);
  if (target !== manifest.version) {
    manifest.version = target;
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n", "utf8");
  }
  const versions = fs.existsSync(versionsPath) ? JSON.parse(fs.readFileSync(versionsPath, "utf8")) : {};
  if (versions[target] !== manifest.minAppVersion) {
    versions[target] = manifest.minAppVersion;
    fs.writeFileSync(versionsPath, JSON.stringify(versions, null, 2) + "\n", "utf8");
  }
  return { version: target, minAppVersion: manifest.minAppVersion };
}

if (require.main === module) {
  const arg = process.argv[2] || "sync";
  const result = syncVersionFiles(path.resolve(__dirname, ".."), arg);
  process.stdout.write(result.version + "\n");
}

module.exports = { SEMVER_RE, nextVersion, syncVersionFiles };
