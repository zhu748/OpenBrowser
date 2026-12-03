"use strict";

const fs = require("node:fs/promises");
const net = require("node:net");
const path = require("node:path");
const { localStorePath, readLocalStore } = require("./local-store");

function validPort(port) {
  return Number.isInteger(port) && port >= 1 && port <= 65535;
}

function savedConfig(settings) {
  const value = settings?.localApi;
  if (value === undefined) return {};
  if (!value || typeof value.open !== "boolean" || typeof value.apiAllowLan !== "boolean" || !validPort(value.port)) {
    throw Error("本地 API 配置损坏");
  }
  return value;
}

async function startupConfig(root, readStore = readLocalStore) {
  try {
    const { data } = await readStore(localStorePath(root));
    return savedConfig(data.settings);
  } catch (error) {
    if (error.code === "ENOENT") return {};
    throw error;
  }
}

function settingsView({ localApi: server, apiKey }, settings) {
  return {
    apiKey,
    port: server.port || settings.localApi?.port || 50325,
    open: Boolean(server.server?.listening),
    apiAllowLan: server.host === "0.0.0.0",
  };
}

function checkPort(server, port) {
  if (!validPort(port)) throw Error("端口范围 1–65535");
  if (server.server?.listening && port === server.port) return port;
  return new Promise((resolve, reject) => {
    const probe = net.createServer();
    probe.once("error", error => {
      if (error.code === "EADDRINUSE" || error.code === "EACCES") resolve(0);
      else reject(error);
    });
    probe.listen(port, "0.0.0.0", () => {
      probe.close(error => error ? reject(error) : resolve(port));
    });
  });
}

async function configure(service, automation, input) {
  const { open, port, apiAllowLan } = savedConfig({ localApi: input });
  if (input.apiKey !== undefined && input.apiKey !== automation.apiKey) throw Error("密钥请使用原重置按钮生成");
  const { localApi: server } = automation;
  const settings = service.data.settings;
  const stored = settings.localApi;
  const host = apiAllowLan ? "0.0.0.0" : "127.0.0.1";
  const wasOpen = Boolean(server.server?.listening);
  if (stored?.open === open && stored.port === port && stored.apiAllowLan === apiAllowLan
    && wasOpen === open && server.host === host && server.port === port && server.requestedPort === port) {
    return settingsView(automation, settings);
  }

  const previous = {
    host: server.host, port: server.port, requestedPort: server.requestedPort,
    allowPortFallback: server.allowPortFallback,
  };
  try {
    await server.stop();
    Object.assign(server, { host, port, requestedPort: port, allowPortFallback: false });
    if (open) await server.start();
    automation.info = { ...server.info(), enabled: open };
    settings.localApi = { open, port: server.port, apiAllowLan };
    await service.save("preferences");
    return settingsView(automation, settings);
  } catch (error) {
    try {
      await server.stop();
      Object.assign(server, previous);
      if (wasOpen) await server.start();
      automation.info = { ...server.info(), enabled: wasOpen };
    } catch (rollback) {
      throw new AggregateError([error, rollback], "API 配置失败且旧服务恢复失败：" + error.message + "；" + rollback.message);
    }
    throw error;
  }
}

async function request(service, method, params) {
  const automation = service.automation?.();
  const server = automation?.localApi;
  if (!server) throw Error("本地 API 服务尚未就绪");

  switch (method) {
    case "get":
      return settingsView(automation, service.data.settings);
    case "mcp-config":
      return {
        mcpServers: {
          openbrowser: {
            command: process.execPath,
            args: [path.resolve(__dirname, "../automation/mcp-server.js")],
            env: {
              ELECTRON_RUN_AS_NODE: "1",
              OPENBROWSER_API_HOST: "127.0.0.1",
              OPENBROWSER_API_PORT: String(settingsView(automation, service.data.settings).port),
              OPENBROWSER_API_KEY: automation.apiKey,
              OPENBROWSER_USER_DATA: service.root,
              OPENBROWSER_MCP_MODE: "manage",
            },
          },
        },
      };
    case "reference":
      return fs.readFile(path.resolve(__dirname, "../automation/README.md"), "utf8");
    case "status":
      return { success: true, ...server.info(), open: Boolean(server.server?.listening) };
    case "check-port":
      return checkPort(server, Number(params.port));
    case "set":
      return configure(service, automation, params);
    default:
      throw Error("未知本地 API 操作");
  }
}

module.exports = { request, startupConfig, savedConfig };
