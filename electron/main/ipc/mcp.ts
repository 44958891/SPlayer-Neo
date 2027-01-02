import { ipcMain } from "electron";
import { getMcpClientConfigParams, getMcpStatus, restartMcpServer } from "@main/services/mcp/http";
import { detectMcpAgents, injectMcpAgentConfig } from "@main/services/mcp/injector";

/** 注册 MCP 服务状态与重启接口 */
export const registerMcpIpc = (): void => {
  ipcMain.handle("mcp:restart", () => restartMcpServer());
  ipcMain.handle("mcp:getStatus", () => getMcpStatus());
  ipcMain.handle("mcp:getClientConfigParams", () => getMcpClientConfigParams());
  ipcMain.handle("mcp:detectAgents", () => detectMcpAgents());
  // 注入参数一律取主进程权威配置，不信任渲染进程传入的端口与密钥
  ipcMain.handle("mcp:injectAgentConfig", (_e, agentId: string) =>
    injectMcpAgentConfig(agentId, getMcpClientConfigParams()),
  );
};
