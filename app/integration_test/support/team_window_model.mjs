// Local model for the Windows team-window acceptance run. All work and records
// are produced by the product Core. stdin "finish" releases the two live workers.
import { createServer } from "node:http";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";

const workerNames = ["摘录", "核查"];
let finish;
const waiting = new Promise(resolve => { finish = resolve; });
let releaseStatus;
const statusMayFinish = new Promise(resolve => { releaseStatus = resolve; });
let releaseScene;
const sceneMayFinish = new Promise(resolve => { releaseScene = resolve; });
const sceneOrder = [
  { title: "整理实验记录", instructions: "将编号复核交给子工位，等子项交付后写复核说明。", outputName: "复核说明.md" },
  { title: "核对术语表", instructions: "核对术语表后必须登记一份交付文件。", outputName: "术语确认.md" },
];

function reply(res, text, name, args) {
  const delta = name ? { tool_calls: [{ index: 0, id: "call_" + randomUUID(), type: "function",
    function: { name, arguments: JSON.stringify(args) } }] } : { content: text };
  for (const [part, reason] of [[{ role: "assistant" }, null], [delta, null], [{}, name ? "tool_calls" : "stop"]]) {
    res.write("data: " + JSON.stringify({ id: "local-proof", object: "chat.completion.chunk", model: "team-window",
      choices: [{ index: 0, delta: part, finish_reason: reason }] }) + "\n\n");
  }
  res.end("data: [DONE]\n\n");
}

function results(messages, tool) {
  const ids = new Set(messages.flatMap(m => m.tool_calls ?? []).filter(t => t.function?.name === tool).map(t => t.id));
  return messages.filter(m => m.role === "tool" && ids.has(m.tool_call_id));
}

const server = createServer(async (req, res) => {
  try {
    const chunks = [];
    for await (const part of req) chunks.push(part);
    const body = JSON.parse(Buffer.concat(chunks));
    const names = body.tools?.map(t => t.function.name) ?? [];
    const messages = body.messages;
    const user = JSON.stringify(messages.findLast(m => m.role === "user")?.content ?? "");
    res.writeHead(200, { "content-type": "text/event-stream" });
    if (names.includes("team_dispatch")) {
      if (user.includes("搭一组资料复核工位")) {
        const index = results(messages, "team_dispatch").length;
        if (index < sceneOrder.length) {
          reply(res, null, "team_dispatch", { ...sceneOrder[index], taskKind: "research" });
        } else {
          reply(res, "整理实验记录和核对术语表已分别派出。编号校对由整理工位委托。" );
        }
      } else if (user.includes("请核验这张剪贴板截图")) {
        const content = messages.findLast(m => m.role === "user")?.content;
        const url = Array.isArray(content) && content.find(part => part.type === "image_url")?.image_url?.url;
        const received = typeof url === "string" && /^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(url);
        reply(res, received ? "已收到可解码的截图。" : "未收到截图内容。");
      } else if (user.includes("再试试")) {
        const status = results(messages, "team_status").at(-1);
        if (!status) reply(res, null, "team_status", {});
        else {
          await statusMayFinish;
          reply(res, "两项任务仍在执行。");
        }
      } else if (/进度|原话|在做什么/.test(user)) {
        const status = results(messages, "team_status").at(-1);
        if (!status) {
          const id = user.match(/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/i)?.[0];
          reply(res, null, "team_status", id ? {taskId: id} : {query: "核查中：正在复核原文。"});
        } else {
          const match = JSON.stringify(status.content).includes("核查中：正在复核原文。");
          reply(res, match ? "核查执行者刚刚说：“核查中：正在复核原文。”" : "目前没有这条公开反馈。");
        }
      } else {
        const index = results(messages, "team_dispatch").length;
        if (!results(messages, "team_models").length) reply(res, null, "team_models", {query: null});
        else if (index < 2) reply(res, null, "team_dispatch", {title: workerNames[index], instructions: workerNames[index] + "附件里的编号并交付报告。", outputName: "report.md", taskKind: "research", profile: {model: index === 0 ? "" : "default"}});
        else reply(res, "摘录和核查两个任务都已派出。");
      }
    } else if (names.includes("write_artifact") && user.includes('整理实验记录')) {
      if (!results(messages, "spawn_child").length) {
        reply(res, null, "spawn_child", { title: "核对样本编号", instructions: "核对三条实验样本的编号，登记校对结果。" });
      } else if (!results(messages, "write_artifact").length) {
        await sceneMayFinish;
        reply(res, null, "write_artifact", { name: "复核说明.md", content: "已将子工位交付的编号校对结果归入实验记录。" });
      } else {
        reply(res, "实验记录整理完成，复核说明已登记。");
      }
    } else if (names.includes("write_artifact") && user.includes('核对样本编号')) {
      if (!results(messages, "write_artifact").length) {
        reply(res, null, "write_artifact", { name: "编号校对.md", content: "# 编号校对\n\n样本 S-01、S-02、S-03 与实验记录一致。" });
      } else {
        reply(res, "## 样本编号复核\n\n已核对三条实验记录，编号均符合原始登记。\n\n- S-01：基准样本，编号一致。\n- S-02：复测样本，编号一致。\n- S-03：对照样本，编号一致。\n\n交付文件已登记，可从成果打开《编号校对.md》。原始记录保留在本工位的运行记录中。");
      }
    } else if (names.includes("write_artifact") && user.includes('核对术语表')) {
      reply(res, "无法核实两条术语的出处，已记录问题并等待后续处理。");
    } else if (names.includes("write_artifact")) {
      const reading = results(messages, "read_workspace_text").at(-1);
      if (!reading) {
        const text = user.includes("核查") ? "核查中：正在复核原文。" : "摘录中：正在提取资料。";
        res.write("data: " + JSON.stringify({id:"local-proof",model:"team-window", choices:[{index:0,delta:{role:"assistant",content:text},finish_reason:null}]}) + "\n\n");
        reply(res, null, "read_workspace_text", {path: "01-input.txt"});
      } else if (!results(messages,"write_artifact").length) {
        await waiting;
        const marker = JSON.stringify(reading.content).match(/DFTEAM-[a-zA-Z0-9-]+/)?.[0] ?? "资料没有编号";
        reply(res, null, "write_artifact", {name:"report.md",content:"核对所得的原文编号为 " + marker});
      } else reply(res, "报告已交付。");
    } else reply(res, "已核对本次运行记录。");
  } catch (error) { res.destroy(error); }
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
console.log(JSON.stringify({port:server.address().port}));
const input = createInterface({input:process.stdin});
input.on("line", line => {
  if (line === "finish") finish();
  if (line === "release-status") releaseStatus();
  if (line === "finish-scene") releaseScene();
});
input.on("close", () => { releaseStatus(); finish(); releaseScene(); server.closeAllConnections(); server.close(); });
