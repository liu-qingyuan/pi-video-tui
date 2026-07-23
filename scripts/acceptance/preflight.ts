import { constants as fsConstants } from "node:fs";
import { access, readFile, realpath, stat } from "node:fs/promises";
import { join, resolve as resolvePath } from "node:path";
import { runChild, type ChildResult } from "./process-supervisor.ts";

const EXPECTED_PI_VERSION = "0.81.1";

export interface PreflightOptions {
  repositoryRoot: string;
  videoPath?: string;
  nativeBinary: string;
  piBinary: string;
}

export interface PreflightCheck {
  name: string;
  status: "passed" | "failed";
  detail: string;
}

export interface PreflightResult {
  status: "passed";
  piVersion: string;
  piTuiVersion: string;
  pythonVersion: string;
  libmpvVersion: string;
  videoPath: string;
  nativeBinary: string;
  piBinary: string;
  checks: PreflightCheck[];
}

export class PreflightFailure extends Error {
  readonly checks: PreflightCheck[];

  constructor(message: string, checks: PreflightCheck[]) {
    super(message);
    this.name = "PreflightFailure";
    this.checks = checks;
  }
}

export async function runPreflight(options: PreflightOptions): Promise<PreflightResult> {
  const checks: PreflightCheck[] = [];
  const check = async <T>(
    name: string,
    operation: () => Promise<T>,
    detail: (value: T) => string,
  ): Promise<T> => {
    try {
      const value = await operation();
      checks.push({ name, status: "passed", detail: detail(value) });
      return value;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      checks.push({ name, status: "failed", detail: message });
      throw new PreflightFailure(`${name}: ${message}`, checks);
    }
  };

  await check("Node.js", async () => {
    const [major = 0, minor = 0] = process.versions.node.split(".").map(Number);
    if (major < 22 || (major === 22 && minor < 19)) {
      throw new Error(`Node.js >=22.19.0 is required; found ${process.versions.node}`);
    }
    return process.versions.node;
  }, (version) => version);

  const pythonVersion = await check("Python PTY support", async () => {
    const result = await runChild("python3", [
      "-c",
      "import fcntl, pty, termios; import platform; print(platform.python_version())",
    ], { timeoutMs: 5_000 });
    assertCompletedChild(result, [0], "python3 PTY probe");
    return result.stdout.trim();
  }, (version) => version);

  const piBinary = await check("repository Pi CLI", async () => {
    await access(options.piBinary, fsConstants.X_OK);
    return realpath(options.piBinary);
  }, (path) => path);
  const piVersion = await check("Pi version", async () => {
    const result = await runChild(piBinary, ["--version"], { timeoutMs: 5_000 });
    assertCompletedChild(result, [0], "Pi version probe");
    const version = result.stdout.trim();
    if (version !== EXPECTED_PI_VERSION) {
      throw new Error(`Pi ${EXPECTED_PI_VERSION} is required; found ${version || "unavailable"}`);
    }
    return version;
  }, (version) => version);
  const piTuiVersion = await check("Pi TUI version", async () => {
    const packageJson = JSON.parse(await readFile(
      join(options.repositoryRoot, "node_modules", "@earendil-works", "pi-tui", "package.json"),
      "utf8",
    )) as { version?: unknown };
    if (packageJson.version !== EXPECTED_PI_VERSION) {
      throw new Error(`Pi TUI ${EXPECTED_PI_VERSION} is required; found ${String(packageJson.version)}`);
    }
    return packageJson.version;
  }, (version) => version);

  const videoPath = await check("media input", async () => {
    if (!options.videoPath) {
      throw new Error("--video is required and no media fixture is stored in the repository");
    }
    const path = resolvePath(options.videoPath);
    const metadata = await stat(path);
    if (!metadata.isFile()) throw new Error(`media path is not a regular file: ${path}`);
    await access(path, fsConstants.R_OK);
    return path;
  }, (path) => path);

  const nativeBinary = await check("real native sidecar", async () => {
    const path = await realpath(options.nativeBinary);
    await access(path, fsConstants.X_OK);
    const proxyPath = await realpath(join(
      options.repositoryRoot,
      "scripts",
      "acceptance",
      "native-proxy.py",
    ));
    if (path === proxyPath) {
      throw new Error("--native must name the real sidecar, not the acceptance proxy");
    }
    return path;
  }, (path) => path);

  const libmpvVersion = await check("libmpv", async () => {
    const pkgConfig = await runChild(
      "pkg-config",
      ["--modversion", "mpv"],
      { timeoutMs: 5_000 },
    );
    assertCompletedChild(pkgConfig, [0], "pkg-config mpv probe");
    const loader = await runChild(nativeBinary, ["--help"], { timeoutMs: 5_000 });
    assertCompletedChild(loader, [2], "native/libmpv loader probe");
    if (!loader.stderr.includes("Usage: pi-video-tui-native")) {
      throw new Error(loader.stderr.trim() || "native sidecar could not load libmpv");
    }
    return pkgConfig.stdout.trim();
  }, (version) => version);

  await check("acceptance helpers", async () => {
    const paths = [
      join(options.repositoryRoot, "scripts", "acceptance", "pty-driver.py"),
      join(options.repositoryRoot, "scripts", "acceptance", "native-proxy.py"),
      join(options.repositoryRoot, "src", "index.ts"),
    ];
    await Promise.all(paths.map((path) => access(path, fsConstants.R_OK)));
    await access(paths[1]!, fsConstants.X_OK);
    return paths;
  }, (paths) => paths.join(", "));

  return {
    status: "passed",
    piVersion,
    piTuiVersion,
    pythonVersion,
    libmpvVersion,
    videoPath,
    nativeBinary,
    piBinary,
    checks,
  };
}

export function assertCompletedChild(
  result: ChildResult,
  expectedCodes: readonly number[],
  description: string,
): void {
  if (result.timedOut) throw new Error(`${description} timed out`);
  if (result.code === null || !expectedCodes.includes(result.code)) {
    const detail = result.stderr.trim() || result.stdout.trim();
    throw new Error(detail || `${description} exited with code ${result.code ?? "null"}`);
  }
}
