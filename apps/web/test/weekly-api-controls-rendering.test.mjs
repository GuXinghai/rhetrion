import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import test from "node:test";
import electron from "electron";

// Run the production component and styles in Chromium, with no provider data,
// credentials, or application profile. A DOM mock cannot detect transparent ink.
async function rendererProbe() {
  const { app, BrowserWindow } = require("electron");
  const fs = require("node:fs"), path = require("node:path"), http = require("node:http");
  const [root, temporary] = process.argv.slice(2);
  app.setPath("userData", path.join(temporary, "profile"));
  app.on("window-all-closed", () => {});
  let server, window;
  try {
    await app.whenReady();
    const files = new Set(["styles.css", "window-background.css", "weekly-api-chart.js", "weekly-api-intervals.js",
      "overview-workload.js", "codex-catalog.generated.js", "localization.js", "i18n.generated.js"]);
    server = http.createServer((request, response) => {
      const name = new URL(request.url, "http://127.0.0.1").pathname.slice(1);
      if (name === "") {
        response.setHeader("Content-Type", "text/html; charset=utf-8");
        response.end('<!doctype html><html lang="zh-Hans"><head><link rel="stylesheet" href="/styles.css"><link rel="stylesheet" href="/window-background.css"></head><body class="electron-dashboard"><div id="window-background-layer"></div><main class="dashboard-shell"><section id="allowance-screen" class="allowance-simple"><div class="segmented-control" id="reference"><button aria-pressed="true">24时</button><button aria-pressed="false">7天</button></div></section></main></body></html>');
      } else if (files.has(name)) {
        response.setHeader("Content-Type", name.endsWith(".css") ? "text/css" : "text/javascript");
        response.end(fs.readFileSync(path.join(root, "apps/web/public", name)));
      } else { response.writeHead(404); response.end(); }
    });
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    window = new BrowserWindow({ show: false, width: 1280, height: 900,
      webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false } });
    await window.loadURL(`http://127.0.0.1:${server.address().port}/`);
    window.webContents.debugger.attach("1.3");
    await window.webContents.executeJavaScript(`(async () => {
      const {mountWeeklyApiChart} = await import('/weekly-api-chart.js');
      const {translate} = await import('/localization.js');
      const {renderOverviewWorkload} = await import('/overview-workload.js');
      const overview=document.createElement('section');
      renderOverviewWorkload(overview,{status:'available',errors:[],workHoursByWindow:{1:[],3:[],7:[]}},
        {translate:(key,values)=>translate(key,values,'zh-Hans'),locale:'zh-CN'});
      overview.replaceChildren(overview.querySelector('[data-workload-card="hours"]'));
      // The allowance screen overrides the dashboard palette. Compare each
      // control against the shared style in its own section.
      const reference=document.querySelector('#reference').cloneNode(true);
      reference.id='hours-reference';
      overview.append(reference);
      document.querySelector('.dashboard-shell').prepend(overview);
      const chart = mountWeeklyApiChart({documentRef:document,t:(key,values)=>translate(key,values,'zh-Hans'),
        formatMoney:n=>'$'+n,formatInstant:()=>'',onDetails:()=>{},onRetry:()=>{}});
      document.querySelector('#allowance-screen').append(chart.root);
      const start=Date.UTC(2026,9,10),end=start+3600000;
      chart.update({period:'24h',planType:'plus',startMs:start,endMs:end,
        generatedAt:new Date(end).toISOString(),projection:{status:'available',rows:[
          {startMs:start,endMs:end,weeklyUsd:100,apiUsd:'1',segment:1,reason:null,
            quotaPosition:{cycleOrdinal:1,fromUsedPp:1,toUsedPp:2}}
        ]}});
    })()`);
    const results = [];
    for (const width of [1280, 480]) {
      window.setContentSize(width, 900);
      for (const theme of ["light", "dark"]) {
        for (const background of ["default", "white", "color", "image"]) {
          await window.webContents.executeJavaScript(`(() => {
            const root=document.documentElement;
            root.dataset.theme=${JSON.stringify(theme)};
            root.toggleAttribute('data-window-background',${background !== "default"});
            root.style.setProperty('--window-background-color',${JSON.stringify(background === "color" ? "#F0F9FF" : "#FFFFFF")});
            document.querySelector('#window-background-layer').style.backgroundImage=
              ${JSON.stringify(background === "image" ? "linear-gradient(120deg,#f0f9ff,#f5f3ff)" : "none")};
          })()`);
          const hours = days => `[data-work-hours-days="${days}"]`;
          const time = "#weekly-api-view-time", quota = "#weekly-api-view-quota";
          for (const [mode, other] of [[time, quota], [quota, time],
            [hours(1), hours(3)], [hours(3), hours(7)], [hours(7), hours(1)]]) {
            await window.webContents.executeJavaScript(`document.querySelector('${mode}').click()`);
            window.webContents.focus();
            for (const type of ["keyDown", "keyUp"]) {
              await window.webContents.debugger.sendCommand("Input.dispatchKeyEvent", {
                type, key: "Tab", code: "Tab", windowsVirtualKeyCode: 9,
              });
            }
            // Complete focus/layout changes before measuring the pointer target.
            // Await Chromium's input acknowledgement; sendInputEvent plus a fixed
            // delay can sample the previous hover in a hidden window.
            const point = await window.webContents.executeJavaScript(`(() => {
              document.querySelector('${mode}').focus({preventScroll:true});
              document.getAnimations().forEach(animation=>animation.finish());
              const r=document.querySelector('${other}').getBoundingClientRect();
              return {x:Math.round(r.x+r.width/2),y:Math.round(r.y+r.height/2)};
            })()`);
            // Hidden windows need an explicit frame to commit hit-test geometry.
            await window.webContents.capturePage();
            await window.webContents.debugger.sendCommand("Input.dispatchMouseEvent", { type: "mouseMoved", ...point });
            const state = await window.webContents.executeJavaScript(`(() => {
              const selected=document.querySelector('${mode}');
              // Finish CSS transitions deterministically, including offscreen
              // windows where Chromium may defer their first rendered frame.
              document.getAnimations().forEach(animation=>animation.finish());
              const sample=el=>{const s=getComputedStyle(el);return {
                color:s.color,background:s.backgroundColor,border:s.borderTopColor,
                outline:s.outlineStyle,outlineWidth:s.outlineWidth,pressed:el.getAttribute('aria-pressed'),
                text:el.textContent,hovered:el.matches(':hover')};};
              const reference=selected.closest('#allowance-screen, .workload-overview').querySelector('#reference button, #hours-reference button');
              return {selected:sample(selected),reference:sample(reference),
                other:sample(document.querySelector('${other}')),
                focused:document.activeElement===selected};
            })()`);
            results.push({ width, theme, background, mode, state });
          }
          if (theme === "light" && background === "white") {
            fs.writeFileSync(path.join(temporary, `controls-${width}.png`), (await window.webContents.capturePage()).toPNG());
          }
        }
      }
    }
    fs.writeFileSync(path.join(temporary, "result.json"), JSON.stringify(results));
    window.destroy(); server.close(); app.quit();
  } catch (error) {
    fs.writeFileSync(path.join(temporary, "failure.txt"), String(error));
    window?.destroy(); server?.close(); app.exit(1);
  }
}

test("time, quota and work-hour controls retain visible ink, selection, hover and focus with custom backgrounds", {
  skip: process.platform !== "win32" || process.arch !== "x64",
  timeout: 30_000,
}, async () => {
  const temporary = await mkdtemp(join(tmpdir(), "rhetrion-controls-rendering-"));
  try {
    const script = join(temporary, "probe.cjs");
    await writeFile(script, `(${rendererProbe.toString()})()`);
    const environment = { ...process.env }; delete environment.ELECTRON_RUN_AS_NODE;
    await promisify(execFile)(electron, [script, fileURLToPath(new URL("../../../", import.meta.url)), temporary],
      { env: environment, windowsHide: true, timeout: 25_000, maxBuffer: 64 * 1024 });
    const results = JSON.parse(await readFile(join(temporary, "result.json"), "utf8"));
    assert.equal(results.length, 80);
    for (const { width, theme, background, mode, state } of results) {
      const context = `${width}/${theme}/${background}/${mode} ${JSON.stringify(state)}`;
      for (const key of ["color", "background", "border"]) {
        assert.equal(state.selected[key], state.reference[key], `${context}: shared selected ${key}`);
      }
      for (const button of [state.selected, state.other]) {
        assert.ok(button.text.length > 0, `${context}: visible label`);
        assert.match(button.color, /^rgb\(/u, `${context}: opaque text`);
        assert.notEqual(button.color, button.background, `${context}: text differs from fill`);
      }
      assert.equal(state.selected.pressed, "true", context);
      assert.equal(state.other.pressed, "false", context);
      assert.equal(state.other.hovered, true, `${context}: pointer hover`);
      assert.equal(state.focused, true, context);
      assert.equal(state.selected.outline, "solid", `${context}: focus indicator`);
      // Windows display scaling rounds the 3 CSS px outline to device pixels.
      assert.ok(parseFloat(state.selected.outlineWidth) >= 2, `${context}: visible focus width`);
    }
  } finally {
    // Only the fresh directory returned by mkdtemp belongs to this test.
    await rm(temporary, { recursive: true, force: true });
  }
});
