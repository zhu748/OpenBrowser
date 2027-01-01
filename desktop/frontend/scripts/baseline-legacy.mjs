/** Capture real, unchanged workbench pages. Run only against a disposable old checkout.
 * No live user profiles, accounts, browser jobs, downloads or remote connectors are exercised. */
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';

const [oldApp, evidence, viewportArg = '1448x960'] = process.argv.slice(2);
if (!oldApp || !evidence || process.argv.length > 5) throw new Error('Usage: node scripts/baseline-legacy.mjs <old Browserapp path> <fresh output directory> [WIDTHxHEIGHT]');
if (!/^[0-9]{3,4}x[0-9]{3,4}$/.test(viewportArg)) throw new Error('Invalid viewport');
const [width, height] = viewportArg.split('x').map(Number);
if (width < 960 || height < 640 || width > 4096 || height > 2160) throw new Error('Unsupported viewport');
const appRoot = path.resolve(oldApp), out = path.resolve(evidence);
await fs.mkdir(out, { recursive: false }); // never overwrite a previous baseline
const require = createRequire(path.join(appRoot, 'package.json'));
const { launchVisualApp } = require('./rebuild/source-visual-selftest-helpers.cjs');
const { openWorkspacePage } = require('./rebuild/selftest-helpers.cjs');
const data = await fs.mkdtemp(path.join(os.tmpdir(), 'ob-baseline-'));
const rev = execFileSync('git', ['rev-parse','HEAD'], { cwd: appRoot, encoding:'utf8' }).trim();
const routes = {
  main: ['/browser/list','/kernels','/templates','/projects/list','/projects/local-default','/agent','/agent/create','/account/list','/account/create','/extensions','/browser/create','/synchronizer'],
  workspace: ['/api-keys','/agent-console','/agent-console/task-manager','/agent-console/templates','/agent-console/template-store','/agent-console/mcp','/agent-console/settings','/agent-console/skills'],
};
const report = { commit:rev, electron:require('electron/package.json').version, platform:process.platform, arch:process.arch, data:'new isolated, empty local workspace', locale:'zh-CN', viewport:{width,height}, limitations:['Page-level captures only. Modal, focus, hover, seeded edit states, Windows native title bars and other locales require separate baselines.','Views are captured after visible text and fonts stabilize, not a guarantee that all asynchronous resources have completed.'], pages:[] };
let app;
try {
  app = await launchVisualApp(appRoot, data, 'workbench');
  const main = await app.firstWindow();
  await main.waitForFunction(() => globalThis.__router && globalThis.__localRequest, undefined, {timeout:20000});
  for (const [mode, paths] of Object.entries(routes)) {
    for (const route of paths) {
      let page;
      try {
        page = mode === 'workspace' ? await openWorkspacePage(app, route) : main;
        page.setDefaultTimeout(7000);
        if (mode === 'main') await page.evaluate(r => globalThis.__router.push(r), route);
        await page.waitForFunction(r => globalThis.__router?.currentRoute.value.path === r, route, {timeout:8000});
        await page.setViewportSize(report.viewport);
        for (const theme of ['light','dark']) {
          await page.evaluate(async t => {
            const { n: useTheme } = await import('/assets/theme-mq6SsndU.js');
            useTheme().setTheme(t);
            await document.fonts.ready;
          },theme);
          await page.waitForFunction(t => document.documentElement.dataset.theme === t, theme);
          await page.waitForFunction(() => document.body.innerText.trim().length > 0);
          await page.evaluate(() => new Promise(done => requestAnimationFrame(() => requestAnimationFrame(done))));
          const name = route.slice(1).replaceAll('/','-') + '-' + theme + '.png';
          const bits = await page.screenshot({path:path.join(out,name), scale:'css',caret:'hide',animations:'disabled'});
          report.pages.push({route,theme,file:name,sha256:createHash('sha256').update(bits).digest('hex')});
        }
      } catch (error) { report.pages.push({route,error:String(error).slice(0,500)}); }
      finally {
        if (mode === 'workspace' && page && page !== main) await page.close().catch(() => {});
      }
    }
  }
} catch (error) { report.error = String(error); }
finally {
  await app?.close().catch(() => {});
  await fs.writeFile(path.join(out,'manifest.json'),JSON.stringify(report,null,2)+'\n');
  await fs.rm(data,{recursive:true,force:true});
}
const errors = report.pages.filter(p=>p.error).length + Number(Boolean(report.error));
console.log(JSON.stringify({out,images:report.pages.filter(p=>p.file).length,errors,detail:report.error}));
if (errors) process.exitCode = 1;
