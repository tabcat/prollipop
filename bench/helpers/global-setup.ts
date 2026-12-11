import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TEMP_ROOT_ENV } from "./level.js";

export default function setup(): () => void {
  const root = mkdtempSync(join(tmpdir(), "prollipop-bench-run-"));
  process.env[TEMP_ROOT_ENV] = root;
  return () => rmSync(root, { recursive: true, force: true });
}
