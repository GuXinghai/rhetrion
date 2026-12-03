import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import test from "node:test";

const require = createRequire(import.meta.url);
const builder = createRequire(require.resolve("electron-builder/package.json"));
const app = createRequire(builder.resolve("app-builder-lib/package.json"));
const rebuild = createRequire(app.resolve("@electron/rebuild"));
const gyp = createRequire(rebuild.resolve("node-gyp/package.json"));
const digest = bytes => createHash("sha256").update(bytes).digest("hex");

test("builder batch arguments stay literal outside node_modules bin shims", {
  skip: process.platform !== "win32",
}, async () => {
  const temporary = await mkdtemp(join(tmpdir(), "rhetrion-batch-security-"));
  try {
    const utility = createRequire(app.resolve("builder-util/package.json"));
    assert.equal(utility("cross-spawn/package.json").version, "7.1.2");
    const spawn = utility("cross-spawn");
    const batch = join(temporary, "forward arguments.cmd");
    const collect = join(temporary, "collect.cjs");
    await writeFile(collect, "process.stdout.write(JSON.stringify(process.argv.slice(2)))");
    await writeFile(batch, `@"${process.execPath}" "${collect}" %*\r\n`);
    const args = ['literal" & echo injected>injected.txt & rem "', "%RHE_BATCH_PROBE%", "!RHE_BATCH_PROBE!"];
    const result = spawn.sync(batch, args, {
      cwd: temporary, encoding: "utf8", windowsHide: true,
      env: { ...process.env, RHE_BATCH_PROBE: "must-not-expand" },
    });
    assert.equal(result.status, 0, "batch forwarding succeeds");
    assert.deepEqual(JSON.parse(result.stdout), args);
    await assert.rejects(readFile(join(temporary, "injected.txt")), { code: "ENOENT" });
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
});

test("node-gyp installs synthetic headers through both tar file and download consumers", async t => {
  const temporary = await mkdtemp(join(tmpdir(), "rhetrion-header-security-"));
  const tar = gyp("tar");
  assert.equal(gyp("tar/package.json").version, "8.0.2");
  assert.equal(app("tar/package.json").version, "8.0.2");
  let server;
  try {
    const source = join(temporary, "source");
    const prefix = "node-v26.2.0";
    await mkdir(join(source, prefix, "include", "node"), { recursive: true });
    await writeFile(join(source, prefix, "include", "node", "synthetic.h"), "/* synthetic */\n");
    await writeFile(join(source, prefix, "common.gypi"), "{}\n");
    await writeFile(join(source, prefix, "ignored.txt"), "excluded\n");
    const archive = join(temporary, `${prefix}-headers.tar.gz`);
    // These are the builder's existing file-based create/extract signatures.
    await tar.create({ cwd: source, file: archive, gzip: true, portable: true }, [prefix]);
    const builderOutput = join(temporary, "builder-extraction");
    await mkdir(builderOutput);
    await app("tar").extract({ file: archive, cwd: builderOutput, strip: 1 });
    assert.equal(await readFile(join(builderOutput, "include", "node", "synthetic.h"), "utf8"), "/* synthetic */\n");
    const archiveBytes = await readFile(archive);
    const library = Buffer.from("synthetic node library\n");
    let corruptChecksum = false;
    let downloads = 0;
    server = createServer((request, response) => {
      const route = request.url;
      if (route === `/v26.2.0/${prefix}-headers.tar.gz`) {
        downloads++;
        response.end(archiveBytes);
      } else if (route === "/v26.2.0/win-x64/node.lib") {
        response.end(library);
      } else if (route === "/v26.2.0/SHASUMS256.txt") {
        response.end(`${corruptChecksum ? "0".repeat(64) : digest(archiveBytes)}  ${prefix}-headers.tar.gz\n${digest(library)}  win-x64/node.lib\n`);
      } else {
        response.writeHead(404); response.end();
      }
    });
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    const origin = `http://127.0.0.1:${server.address().port}`;
    const install = async (name, extra = []) => {
      const devDir = join(temporary, name);
      await promisify(execFile)(process.execPath, [gyp.resolve("node-gyp/bin/node-gyp.js"),
        "install", "--target=26.2.0", "--arch=x64", `--devdir=${devDir}`, `--dist-url=${origin}`, ...extra],
      { windowsHide: true, timeout: 10_000, maxBuffer: 32 * 1024 });
      return join(devDir, "26.2.0");
    };
    for (const mode of ["download", "file"]) {
      await t.test(mode, async () => {
        const installed = await install(mode, mode === "file" ? [`--tarball=${archive}`] : []);
        assert.equal(await readFile(join(installed, "include", "node", "synthetic.h"), "utf8"), "/* synthetic */\n");
        assert.equal(await readFile(join(installed, "common.gypi"), "utf8"), "{}\n");
        await assert.rejects(readFile(join(installed, "ignored.txt")), { code: "ENOENT" });
        if (process.platform === "win32") assert.deepEqual(await readFile(join(installed, "x64", "node.lib")), library);
      });
    }
    assert.equal(downloads, 1, "only the streaming consumer downloads the archive");
    corruptChecksum = true;
    await t.test("download checksum mismatch remains a failure", async () => {
      await assert.rejects(install("bad-checksum"), error => error.code === 1);
      await assert.rejects(readFile(join(temporary, "bad-checksum", "26.2.0", "installVersion")), { code: "ENOENT" });
    });
  } finally {
    if (server) await new Promise(resolve => server.close(resolve));
    await rm(temporary, { recursive: true, force: true });
  }
});
