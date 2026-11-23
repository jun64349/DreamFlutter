import { execFile } from "node:child_process";
import { extname } from "node:path";
import { fileURLToPath } from "node:url";
import { bundledPython } from "../../../../agent/toolchain.ts";
import { RpcError, type Params } from "../../../../core.ts";

const byteLimit = 8 * 1024 * 1024;
const extractor = fileURLToPath(new URL("./assets/research-extract.py", import.meta.url));
let readers = 0;

/** The caller supplies the bytes selected in the native dialog, never a path or executable. */
export async function extractResearchFile(params: Params): Promise<{ text: string }> {
	const extension = typeof params.name === "string" ? extname(params.name).toLowerCase() : "";
	if (extension !== ".pdf" && extension !== ".docx") throw new RpcError("invalid_params", "请选择 PDF 或 DOCX 文件。");
	if (typeof params.base64 !== "string" || !params.base64.length || params.base64.length > Math.ceil(byteLimit / 3) * 4) {
		throw new RpcError("invalid_params", "每份 PDF 或 Word 文件最多 8 MiB，且文件不能为空。");
	}
	const bytes = Buffer.from(params.base64, "base64");
	if (bytes.length > byteLimit || bytes.toString("base64") !== params.base64) throw new RpcError("invalid_params", "文件内容不完整。");
	const python = bundledPython();
	if (!python) throw new RpcError("unavailable", "找不到随包的文档读取工具，请检查安装。");
	if (readers >= 2) throw new RpcError("busy", "正在读取其他文档，请稍后重试。");
	readers++;
	try {
		const output = await new Promise<string>((resolve, reject) => {
			const child = execFile(python, ["-I", "-B", extractor, extension], {
				encoding: "utf8", windowsHide: true, timeout: 25_000, maxBuffer: 2 * 1024 * 1024,
			}, (error, stdout) => {
				if (error) reject(new RpcError("unavailable", "读取文档超时或失败，请拆分后重试。"));
				else resolve(stdout);
			});
			child.stdin?.on("error", error => {
				if ((error as NodeJS.ErrnoException).code !== "EPIPE") reject(new RpcError("unavailable", "无法读取文档内容。"));
			});
			child.stdin?.end(bytes);
		});
		const result = JSON.parse(output);
		if (typeof result.error === "string") throw new RpcError("invalid_params", result.error);
		if (typeof result.text !== "string") throw new RpcError("unavailable", "文档读取工具没有返回正文。");
		return { text: result.text };
	} finally {
		readers--;
	}
}
