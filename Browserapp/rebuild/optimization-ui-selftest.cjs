"use strict";
const { openWorkspacePage, waitUntil } = require("./selftest-helpers.cjs");
const assert = require("node:assert/strict"), fs = require("node:fs/promises"),
  path = require("node:path"), os = require("node:os");
async function main() {
  const { _electron: electron } = require("playwright");
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "ob-ui-optimization-"));
  let app;
  try {
    const args = process.platform === "linux" ? ["--no-sandbox", "--ozone-platform=headless", "--disable-gpu", "--ozone-override-screen-size=1366,768"] : [];
    app = await electron.launch({ executablePath: require("electron"),
      args: [...args, path.resolve(__dirname, "..")],
      env: { ...process.env, OPENBROWSER_USER_DATA: root, OPENBROWSER_API_PORT: "0", OPENBROWSER_MASTER_KEY_FILE: path.join(root, "master.key") }, timeout: 30000 });
    let page = await app.firstWindow();
    await page.waitForFunction(() => !!globalThis.__router, null, { timeout: 30000 });
    await app.evaluate(({ ipcMain }) => {
      ipcMain.removeHandler("kernel:list-versions");
      ipcMain.handle("kernel:list-versions", (_event, family) => {
        globalThis.__versionRequestCount = (globalThis.__versionRequestCount || 0) + 1;
        if (family === "firefox") return [{ version: "999.0" }];
        return new Promise((resolve, reject) => { globalThis.__pendingVersions = { resolve, reject }; });
      });
    });
    await page.evaluate(() => globalThis.__router.push("/kernels"));
    await page.getByRole("heading", { name: "已安装内核", exact: true }).waitFor();
    const type = page.getByLabel("内核类型", { exact: true }), version = page.getByLabel("内核版本", { exact: true }),
      load = page.getByRole("button", { name: "获取可下载版本", exact: true });
    await load.click();
    assert(await load.isDisabled(), "duplicate discovery is disabled");
    await type.selectOption("firefox");
    await app.evaluate(() => globalThis.__pendingVersions.resolve([{ version: "145.0.100.0" }]));
    await load.waitFor({ state: "visible" });
    await waitUntil(async () => !(await load.isDisabled()));
    assert.equal(await version.locator("option").count(), 0, "late Chrome versions never populate Firefox");
    await load.click();
    await waitUntil(async () => (await version.inputValue()) === "999.0");
    await type.selectOption("chromium"); await load.click(); await type.selectOption("firefox");
    await app.evaluate(() => globalThis.__pendingVersions.reject(Error("obsolete Chrome failure")));
    await waitUntil(async () => !(await load.isDisabled()));
    assert.equal(await page.getByRole("alert").filter({ hasText: "obsolete Chrome failure" }).count(), 0);
    // The real bridge now transfers only a page, with a preserved total count.
    const longName = "UI layout " + "long-profile-name".repeat(5);
    const projectName = "Layout project " + "long-project-name".repeat(5);
    await page.evaluate(async ({ longName, projectName }) => {
      const project = await globalThis.__localRequest("groups:save", { projectName });
      await globalThis.__localRequest("profiles:create", { windowName: longName, projectId: project.id, os: "Linux" });
      for (let i = 1; i < 15; i++) await globalThis.__localRequest("profiles:create", { windowName: "UI page " + i, os: "Linux" });
    }, { longName, projectName });
    const result = await page.evaluate(() => globalThis.__localApi.window.userGetWindowInfoListList({ page_index: 2, page_size: 5 }));
    assert.equal(result.data.total, 15); assert.equal(result.data.rows.length, 5);
    const editId = result.data.rows[0].id;
    const viewport = await page.evaluate(() => ({ width: innerWidth, height: innerHeight }));
    await page.evaluate(() => globalThis.__router.push("/browser"));
    const scroller = page.locator(".window-table .p-virtualscroller");
    await scroller.locator("tr[data-row-id]").first().waitFor();
    await scroller.getByText(longName, { exact: true }).waitFor();
    await scroller.getByText(projectName, { exact: true }).waitFor();
    assert.equal(await scroller.getByRole("columnheader").count(), 9);
    for (const width of [1240, 1613, 1920]) {
      await page.setViewportSize({ width, height: 720 });
      const overflow = await scroller.evaluate(element => element.scrollWidth - element.clientWidth);
      assert.equal(overflow, 0, `default profile columns fit at ${width}px with long names`);
    }
    await page.setViewportSize({ width: 1024, height: 720 });
    assert(await scroller.evaluate(element => {
      element.scrollLeft = element.scrollWidth;
      return element.scrollLeft > 0;
    }), "narrow windows can still scroll to reach every column");
    await page.setViewportSize(viewport);
    await app.evaluate(({ ipcMain }) => {
      const request = ipcMain._invokeHandlers.get("rebuild:request");
      ipcMain.removeHandler("rebuild:request");
      ipcMain.handle("rebuild:request", (event, method, payload) => {
        if (method === "profiles:update") {
          globalThis.__editSaveAttempts = (globalThis.__editSaveAttempts || 0) + 1;
          return { ipcResult: 1, ok: false, error: { code: "PROFILE_STALE_REV", message: "测试：窗口配置已变更" } };
        }
        return request(event, method, payload);
      });
    });
    const account = await page.evaluate(async () => {
      const [created] = await globalThis.__localRequest('accounts:create', { values: [{
        platformUserName: '账号选择测试', platformUrl: 'https://account-options.example.test/',
      }] });
      globalThis.__localRequests = [];
      return created;
    });
    await page.evaluate(id => globalThis.__router.push({ path: '/browser/edit', query: { id } }), editId);
    const editSave = page.getByRole("button", { name: "保存", exact: true });
    await waitUntil(() => editSave.isEnabled());
    const accountPicker = page.getByText('选择已有账号', { exact: true });
    const accountReads = () => page.evaluate(() => globalThis.__localRequests.filter(method => method === 'accounts:list').length);
    await accountPicker.waitFor();
    assert.equal(await accountReads(), 0, 'the editor only reads account options when opened');
    await accountPicker.click();
    await page.getByText('账号选择测试', { exact: true }).waitFor();
    assert.equal(await accountReads(), 1);
    await page.keyboard.press('Escape');
    await page.getByText('账号选择测试', { exact: true }).waitFor({ state: 'hidden' });
    await page.evaluate(id => globalThis.__localRequest('accounts:update', { platformList: [{ id, platformUserName: '重新读取的账号' }] }), account.id);
    await accountPicker.click();
    await page.getByText('重新读取的账号', { exact: true }).waitFor();
    assert.equal(await accountReads(), 2, 'opening again reads the latest saved accounts');
    await page.keyboard.press('Escape');
    await page.getByText('重新读取的账号', { exact: true }).waitFor({ state: 'hidden' });
    await editSave.click();
    await waitUntil(async () => (await app.evaluate(() => globalThis.__editSaveAttempts)) === 1);
    await page.getByText("测试：窗口配置已变更", { exact: true }).waitFor();
    await waitUntil(() => editSave.isEnabled());
    await editSave.click();
    await waitUntil(async () => (await app.evaluate(() => globalThis.__editSaveAttempts)) === 2);
    await app.evaluate(({ ipcMain }) => {
      const original = ipcMain._invokeHandlers.get("rebuild:request");
      ipcMain.removeHandler("rebuild:request");
      ipcMain.handle("rebuild:request", (event, method, payload) => {
        if (method === "agent:config:get" || method === "agent:config:set")
          return new Promise(resolve => { globalThis.__configResponse = value => resolve({ ipcResult: 1, ok: true, value }); });
        return original(event, method, payload);
      });
    });
    page = await openWorkspacePage(app, '/agent-console/settings');
    const model = page.getByLabel("模型名称", { exact: true }), save = page.getByRole("button", { name: "保存设置", exact: true });
    await model.waitFor(); assert(await model.isDisabled()); assert(await save.isDisabled());
    await app.evaluate(() => globalThis.__configResponse({ provider: "ollama", baseUrl: "http://127.0.0.1:11434", model: "loaded-model", hasApiKey: false }));
    await page.waitForFunction(() => !document.querySelector('[aria-label="模型名称"]')?.disabled);
    await model.fill("saved-model"); await save.click(); await model.fill("newer-draft");
    await app.evaluate(() => globalThis.__configResponse({ hasApiKey: false }));
    await page.waitForFunction(() => ![...document.querySelectorAll("button")].find(button => button.textContent.trim() === "保存设置")?.disabled);
    assert.equal(await model.inputValue(), "newer-draft");
    assert.equal(await page.getByText("设置已保存", { exact: true }).count(), 0, "a late acknowledgement cannot mark a newer draft saved");
    console.log("OPTIMIZATION_UI_SELFTEST OK (real Electron preload/IPC, obsolete kernel responses, bounded profile page, profile column fit, on-demand account options, edit-save recovery, Agent settings draft races)");
  } finally { await app?.close(); await fs.rm(root, { recursive: true, force: true, maxRetries: 3 }); }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
