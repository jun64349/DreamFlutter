import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import test from "node:test";
import { bundledPython } from "../src/agent/toolchain.ts";
import { extractResearchFile } from "../src/dsh/plugins/packages/research-dossier/research-file.ts";
import { startContractHarness } from "./api-contract/harness.ts";

const python = bundledPython();

test("research import reads actual PDF pages and Word body paragraphs without external services", { skip: !python, timeout: 45_000 }, async t => {
	const samples: { pdf: string; docx: string; scan: string } = JSON.parse(execFileSync(python!, ["-I", "-c", `
import io, base64, json
from docx import Document
from pypdf import PdfWriter
from pypdf.generic import DictionaryObject, NameObject, StreamObject

def pdf(lines):
    output = io.BytesIO()
    writer = PdfWriter()
    for line in lines:
        page = writer.add_blank_page(width=300, height=400)
        if not line:
            continue
        font = DictionaryObject({NameObject("/Type"): NameObject("/Font"), NameObject("/Subtype"): NameObject("/Type1"), NameObject("/BaseFont"): NameObject("/Helvetica")})
        page[NameObject("/Resources")] = DictionaryObject({NameObject("/Font"): DictionaryObject({NameObject("/F1"): font})})
        stream = StreamObject()
        stream.set_data(f"BT /F1 12 Tf 30 100 Td ({line}) Tj ET".encode("ascii"))
        page[NameObject("/Contents")] = writer._add_object(stream)
    writer.write(output)
    return base64.b64encode(output.getvalue()).decode()
doc = Document()
doc.add_paragraph("Latency was 24 ms.")
doc.add_table(rows=1, cols=1).cell(0, 0).text = "Comparison: 37 ms."
word = io.BytesIO()
doc.save(word)
print(json.dumps(dict(pdf=pdf(["Test A: 31 ms", "Test B: 52 ms"]), docx=base64.b64encode(word.getvalue()).decode(), scan=pdf([""]))))
`], { encoding: "utf8", windowsHide: true }));
	const api = await startContractHarness(t, { dshWorkbench: true });
	const id = "research-dossier";
	await api.call("plugins.install", { id });
	const extract = (name: string, base64: string) => api.call<{ text: string }>("modules.extractResearchFile", { id, name, base64 });
	const pdf = await extract("实验.pdf", samples.pdf);
	assert.match(pdf.text, /【PDF 第 1 页】\nTest A: 31 ms[\s\S]*【PDF 第 2 页】\nTest B: 52 ms/);
	const word = await extract("实测.DOCX", samples.docx);
	assert.equal(word.text, "Latency was 24 ms.\n\nComparison: 37 ms.");
	await assert.rejects(extract("扫描.pdf", samples.scan), /文本层/);
});

test("research import rejects malformed or unsupported input", async () => {
	await assert.rejects(extractResearchFile({name: "raw.pdf", base64: "??"}), /内容不完整/);
	await assert.rejects(extractResearchFile({name: "raw.zip", base64: "YQ=="}), /PDF 或 DOCX/);
});
