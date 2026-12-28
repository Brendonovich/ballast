import { pathToFileURL } from "node:url";
import { WebSocketServer } from "ws";

export async function startMockObs(options = {}) {
  const requests = [];
  const connections = [];
  const wss = new WebSocketServer({
    host: "127.0.0.1",
    port: 0,
    handleProtocols: (protocols) => (protocols.has("obswebsocket.json") ? "obswebsocket.json" : false),
  });
  await new Promise((resolve) => wss.once("listening", resolve));
  const port = wss.address().port;
  wss.on("connection", (ws) => {
    const connectionNumber = connections.length + 1;
    connections.push(ws);
    ws.send(JSON.stringify({ op: 0, d: { obsWebSocketVersion: "5.6.3", rpcVersion: 1 } }));
    ws.on("message", (data) => {
      let msg;
      try {
        msg = JSON.parse(data.toString());
      } catch {
        return;
      }
      if (msg.op === 1) {
        requests.push({ kind: "identify", data: msg.d, connection: connectionNumber });
        ws.send(JSON.stringify({ op: 2, d: { negotiatedRpcVersion: 1 } }));
        return;
      }
      if (msg.op === 6) {
        const d = msg.d;
        requests.push({
          kind: "request",
          requestType: d.requestType,
          requestData: d.requestData ?? null,
          connection: connectionNumber,
        });
        let responseData = {};
        if (d.requestType === "GetSceneList") {
          responseData = {
            currentProgramSceneName: "Live",
            scenes: [
              { sceneName: "Live", sceneIndex: 1 },
              { sceneName: "Backup", sceneIndex: 0 },
            ],
          };
        }
        if (options.failRequestType === d.requestType) {
          ws.send(
            JSON.stringify({
              op: 7,
              d: {
                requestType: d.requestType,
                requestId: d.requestId,
                requestStatus: { result: false, code: 600, comment: "mock failure" },
              },
            }),
          );
          return;
        }
        ws.send(
          JSON.stringify({
            op: 7,
            d: {
              requestType: d.requestType,
              requestId: d.requestId,
              requestStatus: { result: true, code: 100 },
              responseData,
            },
          }),
        );
        const sceneName = d.requestData && d.requestData.sceneName;
        if (d.requestType === "SetCurrentProgramScene") {
          ws.send(
            JSON.stringify({
              op: 5,
              d: {
                eventType: "CurrentProgramSceneChanged",
                eventIntent: 4,
                eventData: { sceneName, sceneUuid: "mock" },
              },
            }),
          );
          if (options.dropAfterScene && sceneName === options.dropAfterScene) {
            setTimeout(() => ws.terminate(), options.dropDelayMs ?? 40);
          }
        }
      }
    });
  });
  return {
    port,
    requests,
    connections,
    close: () =>
      new Promise((resolve) => {
        for (const ws of connections) {
          try {
            ws.terminate();
          } catch {}
        }
        wss.close(() => resolve());
      }),
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const dropAfter = process.argv[2] && process.argv[2].length > 0 ? process.argv[2] : undefined;
  const server = await startMockObs(dropAfter ? { dropAfterScene: dropAfter } : {});
  console.log("PORT " + server.port);
  process.on("SIGTERM", async () => {
    await server.close();
    process.exit(0);
  });
}