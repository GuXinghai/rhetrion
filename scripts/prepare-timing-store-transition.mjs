import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  classifyTimingStoreTransitionFailure, prepareTimingStoreTransition,
} from "./lib/timing-store-transition.mjs";

const flags = new Map([
  ["--source-root", "sourceRoot"],
  ["--destination-root", "destinationRoot"],
  ["--expected-source-sha256", "expectedSourceSha256"],
  ["--method", "method"],
]);

function invalidArguments() {
  throw new Error("TIMING_STORE_TRANSITION_ARGUMENTS");
}

export function parseTimingStoreTransitionArguments(args) {
  if (!Array.isArray(args) || args.length !== 2 * flags.size) invalidArguments();
  const options = {};
  for (let index = 0; index < args.length; index += 2) {
    const key = flags.get(args[index]);
    const value = args[index + 1];
    if (key === undefined || Object.hasOwn(options, key) || typeof value !== "string"
        || value.length === 0 || value.startsWith("--")) invalidArguments();
    options[key] = value;
  }
  return options;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const controller = new AbortController();
  const cancel = () => controller.abort();
  process.once("SIGINT", cancel);
  try {
    const options = parseTimingStoreTransitionArguments(process.argv.slice(2));
    console.log(JSON.stringify(await prepareTimingStoreTransition({ ...options, signal: controller.signal })));
  } catch (error) {
    console.error(JSON.stringify({ status: "refused", code: error?.message === "TIMING_STORE_TRANSITION_ARGUMENTS"
      ? "TIMING_STORE_TRANSITION_ARGUMENTS" : classifyTimingStoreTransitionFailure(error) }));
    process.exitCode = 1;
  } finally {
    process.removeListener("SIGINT", cancel);
  }
}
