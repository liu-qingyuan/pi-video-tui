import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const result = spawnSync(
  "cargo",
  ["build", "--manifest-path", join(root, "native", "Cargo.toml"), "--release"],
  { cwd: root, env: process.env, stdio: "inherit" },
);

if (result.error) {
  const detail = result.error.code === "ENOENT"
    ? "Cargo was not found. Install Rust, mpv, and pkg-config before installing pi-video-intro."
    : result.error.message;
  console.error(`pi-video-intro native build failed: ${detail}`);
  process.exit(1);
}

process.exit(result.status ?? 1);
