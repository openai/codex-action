import * as core from "@actions/core";
import * as fs from "fs/promises";
import { createConnection } from "node:net";

/**
 * In theory, this is not called until `serverInfoFile` is non-empty, but we
 * will poll in the rare case that it was a partial write.
 */
export async function readServerInfo(serverInfoFile: string): Promise<void> {
  // Reuse has no writer to wait for and no credentials to restart the proxy.
  if (process.env.CODEX_REUSE_PROXY === "true") {
    const port = await reusableProxyPort(serverInfoFile);
    if (port === undefined) {
      throw new Error(
        "No running Responses API proxy found. Start a fresh job or use a new codex-home."
      );
    }
    core.setOutput("port", port.toString());
    return;
  }

  for (let attempt = 0; attempt < 100; attempt++) {
    try {
      const contents = await fs.readFile(serverInfoFile, { encoding: "utf8" });
      const { port } = JSON.parse(contents);
      if (typeof port !== "number") {
        continue;
      }

      core.setOutput("port", port.toString());
      return;
    } catch (error) {
      console.error(`Error reading server info: ${error}`);
      await sleep(100);
    }
  }

  throw Error(`Failed to read server info from ${serverInfoFile}`);
}

async function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function reusableProxyPort(file: string): Promise<number | undefined> {
  try {
    const { pid, port } = JSON.parse(await fs.readFile(file, "utf8"));
    if (
      !Number.isInteger(pid) || pid < 1 || pid > 0x7fffffff ||
      !Number.isInteger(port) || port < 1 || port > 65535
    ) {
      return undefined;
    }

    try {
      process.kill(pid, 0);
    } catch (error) {
      // A proxy owned by another user may exist but refuse signals.
      if ((error as NodeJS.ErrnoException).code !== "EPERM") return undefined;
    }
    return (await isListening(port)) ? port : undefined;
  } catch {
    return undefined;
  }
}

function isListening(port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = createConnection({ host: "127.0.0.1", port });
    const finish = (listening: boolean) => {
      socket.destroy();
      resolve(listening);
    };
    socket.setTimeout(500, () => finish(false));
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
}
