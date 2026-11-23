"""Read a selected PDF or DOCX from stdin and emit its text as UTF-8 JSON."""
import io
import json
import sys
import zipfile
from xml.etree import ElementTree as ET

MAX_FILE = 8 * 1024 * 1024
MAX_TEXT = 250_000
WORD = "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}"


def extract_pdf(stream):
    from pypdf import PdfReader
    reader = PdfReader(stream)
    if reader.is_encrypted and not reader.decrypt(""):
        raise ValueError("请先解锁这份 PDF。")
    if len(reader.pages) > 400:
        raise ValueError("单份 PDF 最多支持 400 页，请拆分后再导入。")
    sections = []
    length = 0
    has_text = False
    for page_no, page in enumerate(reader.pages, 1):
        text = (page.extract_text() or "").strip()
        length += len(text)
        if length > MAX_TEXT:
            raise ValueError("文档正文太长，请分成几份导入。")
        has_text = has_text or bool(text)
        sections.append(f"【PDF 第 {page_no} 页】\n{text}" if text else f"【PDF 第 {page_no} 页无文本层】")
    if not has_text:
        raise ValueError("这份 PDF 没有可读取的文本层，请先做文字识别。")
    return "\n\n".join(sections)


def extract_docx(stream):
    with zipfile.ZipFile(stream) as archive:
        info = archive.getinfo("word/document.xml")
        if info.file_size > MAX_FILE:
            raise ValueError("Word 文档正文过大，请拆分后再导入。")
        body = ET.fromstring(archive.read(info)).find(WORD + "body")
    if body is None:
        raise ValueError("Word 文档缺少正文。")
    paragraphs = []
    for paragraph in body.iter(WORD + "p"):
        pieces = []
        for tag in paragraph.iter():
            if tag.tag == WORD + "t":
                pieces.append(tag.text or "")
            elif tag.tag in (WORD + "br", WORD + "cr"):
                pieces.append("\n")
            elif tag.tag == WORD + "tab":
                pieces.append("\t")
        text = "".join(pieces).strip()
        if text:
            paragraphs.append(text)
    return "\n\n".join(paragraphs)


def main():
    data = sys.stdin.buffer.read(MAX_FILE + 1)
    if len(data) > MAX_FILE:
        raise ValueError("每份 PDF 或 Word 文件最多 8 MiB。")
    if sys.argv[1] == ".pdf":
        text = extract_pdf(io.BytesIO(data))
    else:
        text = extract_docx(io.BytesIO(data))
    if not text.strip():
        raise ValueError("这份资料没有可读取的正文。")
    if len(text) > MAX_TEXT:
        raise ValueError("文档正文太长，请分成几份导入。")
    return {"text": text}


try:
    result = main()
except ValueError as error:
    result = {"error": str(error) if any("\u3400" <= char <= "\u9fff" for char in str(error)) else "文件格式有误，无法读取正文。"}
except Exception:
    result = {"error": "无法读取文档，请确认文件完好并已解锁。"}
sys.stdout.buffer.write(json.dumps(result, ensure_ascii=False).encode("utf-8"))
