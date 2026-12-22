"""Bounded pipe-only text extraction. No archives are extracted to the filesystem."""
import io
import json
import re
import sys
import zipfile
from xml.etree import ElementTree as ET

MAX_INPUT = 8 * 1024 * 1024
MAX_XML = 2 * 1024 * 1024
MAX_TEXT = 30000
data = sys.stdin.buffer.read(MAX_INPUT + 1)

def office_part(archive, name):
    if archive.getinfo(name).file_size > MAX_XML:
        raise ValueError("xml size")
    with archive.open(name) as source:
        raw = source.read(MAX_XML + 1)
    markup = raw.replace(b"\x00", b"").upper()
    if len(raw) > MAX_XML or b"<!DOCTYPE" in markup or b"<!ENTITY" in markup:
        raise ValueError("xml")
    root = ET.fromstring(raw)
    return "\n".join(node.text or "" for node in root.iter() if node.tag.rsplit("}", 1)[-1] in {"t", "v"})


def window(total, read):
    page, count, offset, limit = (map(int, sys.argv[2:]) if len(sys.argv) > 2
                                  else (1, 30, 0, MAX_TEXT))
    if not (1 <= page <= total and 1 <= count <= 30 and offset >= 0 and 1 <= limit <= MAX_TEXT):
        raise ValueError("range")
    # Match JS string offsets without splitting UTF-16 surrogate pairs.
    parts, used = [], 0
    last = min(total, page + count - 1)
    for pos in range(page, last + 1):
        start = offset if pos == page else 0
        raw = (read(pos - 1) or "").encode("utf-16-le")
        if start * 2 > len(raw):
            raise ValueError("offset")
        if parts and used < limit:
            parts.append("\n")
            used += 1
        end = min(len(raw), 2 * (start + limit - used))
        if end > start * 2 and 0xD8 <= raw[end - 1] <= 0xDB:
            end -= 2
        parts.append(raw[start * 2:end].decode("utf-16-le"))
        used += end // 2 - start
        if end < len(raw):
            return {"status": "truncated", "text": "".join(parts),
                    "next": {"page": pos, "page_count": count, "text_offset": end // 2}}
        if used == limit:
            last = pos
            break
    if last < total:
        return {"status": "truncated", "text": "".join(parts),
                "next": {"page": last + 1, "page_count": count}}
    return {"status": "complete", "text": "".join(parts)}


result = {"status": "unsupported", "text": ""}
try:
    if not data or len(data) > MAX_INPUT:
        raise ValueError("size")
    if sys.argv[1] == "pdf":
        from pypdf import PdfReader
        reader = PdfReader(io.BytesIO(data), strict=True)
        if reader.is_encrypted:
            raise ValueError("encrypted")
        result = window(len(reader.pages), lambda i: reader.pages[i].extract_text())
    elif sys.argv[1] == "office":
        with zipfile.ZipFile(io.BytesIO(data)) as archive:
            names = archive.namelist()
            if len(names) > 500:
                raise ValueError("entries")
            selected = [name for name in names if name == "word/document.xml" or name == "xl/sharedStrings.xml" or re.fullmatch(r"(?:xl/worksheets/sheet|ppt/slides/slide)\d+\.xml", name)]
            result = window(len(selected), lambda i: office_part(archive, selected[i]))
    if result["status"] == "complete" and not result["text"]:
        result["status"] = "unsupported"
except Exception:
    result = {"status": "unsupported", "text": ""}
# The Node reader always decodes this pipe as UTF-8, regardless of the OS locale.
sys.stdout.buffer.write(json.dumps(result, ensure_ascii=False).encode("utf-8"))
