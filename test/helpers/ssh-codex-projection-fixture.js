import { statSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";
import { spawnSync } from "node:child_process";
import { SSH_ROLLOUT_PROJECTION_PYTHON } from "../../src/platform/ssh-codex-rollout-projection.js";

export function findSshProjectionPython() {
  const names = process.platform === "win32" ? ["python.exe", "python3.exe"] : ["python3", "python"];
  for (const directory of (process.env.PATH ?? "").split(delimiter)) {
    // Windows Store launchers are not interpreters and may open an interactive UI.
    if (!isAbsolute(directory) || /[\\/]Microsoft[\\/]WindowsApps(?:[\\/]|$)/iu.test(directory)) continue;
    for (const name of names) {
      const path = join(directory, name);
      try { if (statSync(path).isFile()) return path; } catch { /* no interpreter at this candidate */ }
    }
  }
  return null;
}

/** Executes only the canonical pure structure projection against synthetic
 * lines. It does not load remote filesystem, SSH, account or home discovery. */
export function runSshProjectionPython(executable, { lines, models }) {
  const program = String.raw`
import datetime, hashlib, json, re, sys
UUID = r"[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}"
SAFE = (1 << 53) - 1
def digest(text): return hashlib.sha256(text.encode("utf-8")).hexdigest()
` + SSH_ROLLOUT_PROJECTION_PYTHON + String.raw`
fixture = json.load(sys.stdin)
print(json.dumps([project_observation(line,index+1,set(fixture["models"]))
    for index,line in enumerate(fixture["lines"])],separators=(",",":"),allow_nan=False))
`;
  const result = spawnSync(executable, ["-I", "-c", program], {
    input: JSON.stringify({ lines, models }), encoding: "utf8", timeout: 10_000,
    maxBuffer: 4 * 1024 * 1024, windowsHide: true,
  });
  if (result.error || result.status !== 0) throw new Error("synthetic_ssh_projection_python_failed");
  return JSON.parse(result.stdout);
}
