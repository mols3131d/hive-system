import { endianness } from "node:os";

export class QAError extends Error {}

export function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | null)?.code;
}

export function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

const ffiFlag = "--experimental-ffi";
const disabledFfiFlag = "--no-experimental-ffi";
let loadedFfi: typeof import("node:ffi") | undefined;

export function requireFfi(): typeof import("node:ffi") {
  if (loadedFfi) return loadedFfi;
  const [major, minor] = process.versions.node.split(".").map(Number);
  if (major < 26 || (major === 26 && minor < 1)) {
    throw new QAError(
      `Use Node.js 26.1.0 or newer (found v${process.versions.node}).`,
    );
  }
  if (
    process.platform !== "linux" ||
    !["x64", "arm64"].includes(process.arch) ||
    endianness() !== "LE"
  ) {
    throw new QAError("Use 64-bit Ubuntu WSL2 (Linux x86-64 or ARM64).");
  }
  const report = process.report.getReport() as {
    header?: { glibcVersionRuntime?: string };
  };
  if (!report.header?.glibcVersionRuntime) {
    throw new QAError("Use a Node.js build running on Ubuntu's glibc.");
  }
  // The module is absent when gated off or compiled out. Check the build
  // separately so a flag is suggested only for a build that can use it.
  const variables = process.config.variables;
  if (
    ("node_use_ffi" in variables && variables.node_use_ffi === false) ||
    !process.allowedNodeEnvironmentFlags.has(ffiFlag)
  ) {
    throw new QAError(
      `Use a Node.js build with node:ffi support, then pass ${ffiFlag}.`,
    );
  }
  const ffi = process.getBuiltinModule("node:ffi") as
    | typeof import("node:ffi")
    | undefined;
  if (!ffi) {
    throw new QAError(
      `node:ffi is disabled. Run with ${ffiFlag} and remove ${disabledFfiFlag} if present.`,
    );
  }
  loadedFfi = ffi;
  return ffi;
}

export async function runCli(
  help: string,
  run: (args: string[]) => Promise<number>,
): Promise<void> {
  const args = process.argv.slice(2);
  if (args.includes("--help") || args.includes("-h")) {
    console.log(help);
    return;
  }
  try {
    requireFfi();
    process.exitCode = await run(args);
  } catch (error) {
    console.error(`Hive QA: ${message(error)}`);
    process.exitCode = errorCode(error)?.startsWith("ERR_PARSE_ARGS_") ? 2 : 1;
  }
}

// The installed CLI's command-specific envelopes have different data fields.
// biome-ignore lint/suspicious/noExplicitAny: Preserve the installed CLI's payload.
export type Product = Record<string, any>;

export type CommandResult = [number, Buffer, Buffer];
export type Capture = (
  name: string,
  argv: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
  credentials?: NodeJS.ProcessEnv,
) => Promise<CommandResult>;
