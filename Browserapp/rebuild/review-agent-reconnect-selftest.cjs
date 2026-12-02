"use strict";
const { evidencePath } = require("./compiler/evidence-path.cjs");

const { createTestDirectory } = require("./selftest-helpers.cjs");
const { _electron: electron } = require("playwright"),
  fs = require("node:fs/promises"),
  path = require("node:path"),
  http = require("node:http"),
  assert = require("node:assert/strict"),
  { openWorkspacePage, waitUntil } = require("./selftest-helpers.cjs");
(async () => {
  const repo = path.resolve(__dirname, "../.."),
    data = await createTestDirectory("review-reconnect-"),
    result = {
      passed: false,
      checks: [],
      errors: [],
      expectedErrors: [],
      externalRequests: [],
    };
  let app, page;
  const server = http.createServer(async (req, res) => {
    for await (const _ of req) {
    }
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.end(
      "data: " +
        JSON.stringify({
          choices: [{ delta: { content: "重连后的真实模型响应" } }],
        }) +
        "\n\ndata: [DONE]\n\n",
    );
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    app = await electron.launch({
      executablePath: require("electron"),
      args: [
        "--no-sandbox",
        "--ozone-platform=headless",
        "--disable-gpu",
        path.join(repo, "Browserapp"),
      ],
      env: {
        ...process.env,
        OPENBROWSER_USER_DATA: data,
        OPENBROWSER_API_PORT: "0",
      },
    });
    page = await app.firstWindow();
    page.on("pageerror", (e) => result.errors.push(e.message));
    page.on("console", (m) => {
      if (m.type() === "error")
        (m.text().includes("review connection fixture")
          ? result.expectedErrors
          : result.errors
        ).push(m.text());
    });
    page.on("request", (r) => {
      if (/^https?:|^wss?:/.test(r.url()))
        result.externalRequests.push(r.url());
    });
    await page.getByText("暂无窗口", { exact: true }).waitFor();
    assert.equal(await page.evaluate(() => typeof globalThis.__localAgentChannel), "undefined");
    await app.evaluate(
      (_electron, file) => {
        const { AgentService } = process.mainModule.require(file),
          original = AgentService.prototype.request;
        globalThis.__reviewConnection = {
          method: "info",
          failures: 1,
          infoCalls: 0,
        };
        AgentService.prototype.request = async function (method, p) {
          const state = globalThis.__reviewConnection;
          if (method === "info") state.infoCalls++;
          if (state.method === method && state.failures > 0) {
            state.failures--;
            throw Error("review connection fixture " + method);
          }
          return original.call(this, method, p);
        };
      },
      path.join(repo, "Browserapp/rebuild/agent-service.js"),
    );
    const state = () =>
      page.evaluate(() => {
        const c = globalThis.__localAgentChannel?.();
        return (
          c && {
            connected: c.connected.value,
            ready: c.taskLogsReady.value,
            error: c.lastError.value,
          }
        );
      });
    page = await openWorkspacePage(app, "/agent-console");
    await waitUntil(async () =>
      String((await state())?.error).includes("fixture info"),
    );
    assert.equal((await state()).connected, false);
    await page.evaluate(() => globalThis.__localAgentChannel().reconnect());
    assert.equal(
      (await state()).connected,
      true,
      "重连必须重新请求真实后端并恢复连接",
    );
    result.checks.push("首次 info 失败后实际重新连接并恢复 ready");
    await app.evaluate(() => {
      globalThis.__reviewConnection.method = "taskLogs:summary";
      globalThis.__reviewConnection.failures = 1;
    });
    await page.reload();
    await waitUntil(async () =>
      String((await state())?.error).includes("fixture taskLogs:summary"),
    );
    assert.equal(
      (await state()).connected,
      false,
      "部分初始化失败不得报告已连接",
    );
    assert.equal((await state()).ready, false);
    const calls = await app.evaluate(
      () => globalThis.__reviewConnection.infoCalls,
    );
    await page.evaluate(async () => {
      await Promise.all(
        Array.from({ length: 4 }, () =>
          globalThis.__localAgentChannel().reconnect(),
        ),
      );
    });
    assert.equal(
      await app.evaluate(() => globalThis.__reviewConnection.infoCalls),
      calls + 1,
      "并发重连必须合并为一次真实握手",
    );
    assert.deepEqual(await state(), {
      connected: true,
      ready: true,
      error: undefined,
    });
    await page.evaluate(async (port) => {
      await globalThis.__localRequest("agent:config:set", {
        provider: "openai",
        baseUrl: "http://127.0.0.1:" + port,
        model: "reconnect-fixture",
        apiKey: "fixture",
      });
      globalThis.__reviewEvents = [];
      globalThis.__reviewDispose = globalThis
        .__localAgentChannel()
        .subscribe((event) => globalThis.__reviewEvents.push(event));
      const c = await globalThis.__localRequest("agent:createConversation");
      globalThis.__reviewConversation = c.id;
      globalThis
        .__localAgentChannel()
        .send("conversation.run.start", {
          conversationId: c.id,
          message: "重连验收",
          fullAccess: true,
        });
    }, server.address().port);
    await waitUntil(() =>
      page.evaluate(() =>
        globalThis.__reviewEvents.some(
          (event) =>
            event.type === "conversation.run.event" &&
            event.data.event.type === "content_delta",
        ),
      ),
    );
    const deltas = await page.evaluate(() =>
      globalThis.__reviewEvents.filter(
        (event) =>
          event.type === "conversation.run.event" &&
          event.data.event.type === "content_delta",
      ),
    );
    assert.equal(deltas.length, 1, "重连不得重复注册实时事件");
    assert.equal(deltas[0].data.event.data.text, "重连后的真实模型响应");
    await page.evaluate(() => globalThis.__reviewDispose());
    result.checks.push(
      "日志同步失败保持 disconnected；四并发重连只握手一次；真实 SSE 任务事件不重复",
    );
    assert.deepEqual(result.errors, []);
    assert.deepEqual(result.externalRequests, []);
    result.passed = true;
  } catch (error) {
    result.failure = error.stack;
    process.exitCode = 1;
  } finally {
    await app?.close();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await fs.writeFile(
      evidencePath("review-2/agent-reconnect.json"),
      JSON.stringify(result, null, 2),
    );
    console.log(JSON.stringify(result, null, 2));
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
