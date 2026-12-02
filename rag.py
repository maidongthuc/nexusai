"""NEXUS AI - the user's document library (Settings > Documents): retrieval-augmented answers (RAG).

Upload PDF / Word / PowerPoint / Excel / text files once; the agent searches them in every conversation
(search_documents, read_document in agent.py) and cites the document and page.

    upload -> extract text (per page / slide / sheet) -> chunks of ~CHUNK_CHARS characters
           -> embeddings (any OpenAI-compatible /v1/embeddings: Ollama by default, bge-m3)
    search -> hybrid: vector similarity (numpy, cosine) + keyword (SQLite FTS5, BM25,
              accents ignored so "hop dong" finds "hợp đồng"), merged with reciprocal rank fusion

Everything is kept in DOCS_DB (SQLite) and DOCS_DIR (the original files), per user. No LangChain here.

Settings (.env):
    NEXUS_EMBED_BASE_URL   http://localhost:11434/v1   (Ollama; or https://api.openai.com/v1 ...)
    NEXUS_EMBED_MODEL      bge-m3                      (Ollama: `ollama pull bge-m3`)
    NEXUS_EMBED_API_KEY    ollama                      (any value for Ollama)
Changing the model re-indexes every document at the next start (vectors of two models don't mix).
"""

from __future__ import annotations

import asyncio
import io
import json
import os
import re
import sqlite3
import threading
import time
import uuid
from contextlib import closing, contextmanager
from pathlib import Path
from typing import Any, Iterator

import numpy as np
from openai import OpenAI

ROOT = Path(__file__).resolve().parent
DOCS_DB = Path(os.getenv("NEXUS_DOCS_DB", ROOT / "documents.db")).resolve()
DOCS_DIR = Path(os.getenv("NEXUS_DOCS_DIR", ROOT / "user_files" / "_documents")).resolve()
EMBED_BASE_URL = os.getenv("NEXUS_EMBED_BASE_URL", "http://localhost:11434/v1")
EMBED_MODEL = os.getenv("NEXUS_EMBED_MODEL", "bge-m3")
EMBED_API_KEY = os.getenv("NEXUS_EMBED_API_KEY", "ollama")
EMBED_BATCH = int(os.getenv("NEXUS_EMBED_BATCH", "32"))

MAX_FILE_BYTES = 50 * 1024 * 1024
CHUNK_CHARS = 1500     # ~400 tokens of Vietnamese / English
CHUNK_OVERLAP = 200    # the end of a chunk is repeated at the start of the next one
MAX_CHUNKS = 5000      # per document
EXTENSIONS = {
    ".pdf", ".docx", ".pptx", ".xlsx", ".xlsm",
    ".txt", ".md", ".markdown", ".csv", ".json", ".html", ".htm", ".xml", ".yaml", ".yml", ".log",
}

SCHEMA = """
CREATE TABLE IF NOT EXISTS documents (
    id          TEXT    PRIMARY KEY,
    user_id     INTEGER NOT NULL,
    name        TEXT    NOT NULL,
    size        INTEGER NOT NULL,
    status      TEXT    NOT NULL,          -- queued | indexing | ready | error
    error       TEXT,
    pages       INTEGER NOT NULL DEFAULT 0,
    chunks      INTEGER NOT NULL DEFAULT 0,
    model       TEXT,                      -- embedding model of its chunks
    created_at  INTEGER NOT NULL,
    updated_at  INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_documents_user ON documents(user_id, created_at);
CREATE TABLE IF NOT EXISTS chunks (
    id          INTEGER PRIMARY KEY,
    doc_id      TEXT    NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
    user_id     INTEGER NOT NULL,
    ord         INTEGER NOT NULL,          -- 0, 1, 2... in the document
    page        INTEGER,                   -- page / slide / sheet number (1-based), if any
    text        TEXT    NOT NULL,
    embedding   BLOB    NOT NULL           -- float32, normalized
);
CREATE INDEX IF NOT EXISTS idx_chunks_doc ON chunks(doc_id, ord);
CREATE INDEX IF NOT EXISTS idx_chunks_user ON chunks(user_id);
CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(
    text, content='chunks', content_rowid='id', tokenize='unicode61 remove_diacritics 2'
);
CREATE TRIGGER IF NOT EXISTS chunks_ai AFTER INSERT ON chunks BEGIN
    INSERT INTO chunks_fts(rowid, text) VALUES (new.id, new.text);
END;
CREATE TRIGGER IF NOT EXISTS chunks_ad AFTER DELETE ON chunks BEGIN
    INSERT INTO chunks_fts(chunks_fts, rowid, text) VALUES ('delete', old.id, old.text);
END;
"""


@contextmanager
def _db() -> Iterator[sqlite3.Connection]:
    with closing(sqlite3.connect(DOCS_DB, timeout=30)) as conn:
        conn.row_factory = sqlite3.Row
        conn.execute("PRAGMA foreign_keys = ON")
        with conn:
            yield conn


def init() -> None:
    DOCS_DB.parent.mkdir(parents=True, exist_ok=True)
    DOCS_DIR.mkdir(parents=True, exist_ok=True)
    with _db() as conn:
        conn.execute("PRAGMA journal_mode = WAL")
        conn.executescript(SCHEMA)


# ---------------------------------------------------------------- text extraction
def _clean(text: str) -> str:
    text = text.replace("\x00", "").replace("\r\n", "\n").replace("\r", "\n")
    text = re.sub(r"[ \t ]+", " ", text)
    return re.sub(r"\n{3,}", "\n\n", text).strip()


def extract(name: str, data: bytes) -> list[tuple[int | None, str]]:
    """[(page, text)]: pages of a PDF, slides of a deck, sheets of a workbook; one part otherwise."""
    ext = Path(name).suffix.lower()
    if ext == ".pdf":
        from pypdf import PdfReader

        reader = PdfReader(io.BytesIO(data))
        return [(i, page.extract_text() or "") for i, page in enumerate(reader.pages, 1)]
    if ext == ".docx":
        import docx

        doc = docx.Document(io.BytesIO(data))
        lines = [p.text for p in doc.paragraphs]
        for table in doc.tables:
            for row in table.rows:
                lines.append(" | ".join(cell.text.strip() for cell in row.cells))
        return [(None, "\n".join(lines))]
    if ext == ".pptx":
        from pptx import Presentation

        parts = []
        for i, slide in enumerate(Presentation(io.BytesIO(data)).slides, 1):
            lines = []
            for shape in slide.shapes:
                if shape.has_text_frame:
                    lines.append(shape.text_frame.text)
                elif getattr(shape, "has_table", False) and shape.has_table:
                    for row in shape.table.rows:
                        lines.append(" | ".join(c.text.strip() for c in row.cells))
            if slide.has_notes_slide and slide.notes_slide.notes_text_frame:
                lines.append("Notes: " + slide.notes_slide.notes_text_frame.text)
            parts.append((i, "\n".join(lines)))
        return parts
    if ext in {".xlsx", ".xlsm"}:
        from openpyxl import load_workbook

        wb = load_workbook(io.BytesIO(data), read_only=True, data_only=True)
        parts = []
        for i, ws in enumerate(wb.worksheets, 1):
            rows = []
            for row in ws.iter_rows(values_only=True):
                cells = ["" if v is None else str(v) for v in row]
                if any(cells):
                    rows.append(" | ".join(cells).rstrip(" |"))
            parts.append((i, f"Sheet: {ws.title}\n" + "\n".join(rows)))
        return parts
    if ext in {".html", ".htm"}:
        text = data.decode("utf-8", errors="replace")
        text = re.sub(r"(?is)<(script|style)\b.*?</\1>", " ", text)
        text = re.sub(r"(?i)<(br|/p|/div|/li|/tr|/h\d)\b[^>]*>", "\n", text)
        import html

        return [(None, html.unescape(re.sub(r"<[^>]+>", " ", text)))]
    if ext in EXTENSIONS:
        return [(None, data.decode("utf-8", errors="replace"))]
    raise ValueError(f"Unsupported file type: {ext or name}")


def chunk(parts: list[tuple[int | None, str]]) -> list[tuple[int | None, str]]:
    """Split each page into chunks of ~CHUNK_CHARS at paragraph / sentence boundaries."""
    out: list[tuple[int | None, str]] = []
    for page, raw in parts:
        text = _clean(raw)
        if not text:
            continue
        pieces: list[str] = []  # paragraphs, long ones cut at sentences, then at spaces
        for para in re.split(r"\n\s*\n", text):
            while len(para) > CHUNK_CHARS:
                cut = max(para.rfind(". ", 0, CHUNK_CHARS), para.rfind("\n", 0, CHUNK_CHARS))
                if cut < CHUNK_CHARS // 2:
                    cut = para.rfind(" ", 0, CHUNK_CHARS)
                if cut < CHUNK_CHARS // 2:
                    cut = CHUNK_CHARS
                pieces.append(para[: cut + 1].strip())
                para = para[cut + 1 :].strip()
            if para:
                pieces.append(para)
        current = ""
        for piece in pieces:
            if current and len(current) + len(piece) + 2 > CHUNK_CHARS:
                out.append((page, current))
                tail = current[-CHUNK_OVERLAP:]
                tail = tail[tail.find(" ") + 1 :] if " " in tail else tail
                current = tail + "\n\n" + piece
            else:
                current = f"{current}\n\n{piece}" if current else piece
        if current:
            out.append((page, current))
    return out[:MAX_CHUNKS]


# ---------------------------------------------------------------- embeddings
_client: OpenAI | None = None


def _embed_client() -> OpenAI:
    global _client
    if _client is None:
        _client = OpenAI(api_key=EMBED_API_KEY, base_url=EMBED_BASE_URL, timeout=120)
    return _client


def embed(texts: list[str]) -> np.ndarray:
    """Normalized float32 vectors, one row per text."""
    rows: list[list[float]] = []
    for i in range(0, len(texts), EMBED_BATCH):
        res = _embed_client().embeddings.create(model=EMBED_MODEL, input=texts[i : i + EMBED_BATCH])
        rows += [d.embedding for d in sorted(res.data, key=lambda d: d.index)]
    vecs = np.asarray(rows, dtype=np.float32)
    norms = np.linalg.norm(vecs, axis=1, keepdims=True)
    return vecs / np.where(norms == 0, 1, norms)


def check_embeddings() -> dict:
    """Can we embed right now? For the Settings page."""
    try:
        dim = embed(["ping"]).shape[1]
        return {"ok": True, "model": EMBED_MODEL, "base_url": EMBED_BASE_URL, "dim": int(dim)}
    except Exception as err:  # noqa: BLE001
        return {"ok": False, "model": EMBED_MODEL, "base_url": EMBED_BASE_URL, "error": str(err)[:300]}


# ---------------------------------------------------------------- documents
def _row(r: sqlite3.Row) -> dict:
    return {k: r[k] for k in ("id", "name", "size", "status", "error", "pages", "chunks", "created_at", "updated_at")}


def list_documents(user_id: int) -> list[dict]:
    with _db() as conn:
        rows = conn.execute("SELECT * FROM documents WHERE user_id = ? ORDER BY created_at DESC", (user_id,))
        return [_row(r) for r in rows]


def ready_documents(user_id: int) -> list[dict]:
    return [d for d in list_documents(user_id) if d["status"] == "ready"]


def _path(doc_id: str, name: str) -> Path:
    return DOCS_DIR / f"{doc_id}{Path(name).suffix.lower()}"


def add_document(user_id: int, name: str, data: bytes) -> dict:
    """Keep the file and queue it for indexing (index_pending does the work)."""
    name = Path(name).name.strip()
    ext = Path(name).suffix.lower()
    if ext not in EXTENSIONS:
        raise ValueError(f"Unsupported file type: {ext or name}. Use PDF, Word, PowerPoint, Excel or text files.")
    if len(data) > MAX_FILE_BYTES:
        raise ValueError("Files up to 50 MB.")
    doc_id, now = uuid.uuid4().hex, int(time.time())
    _path(doc_id, name).write_bytes(data)
    with _db() as conn:
        # same name again: replace the old version
        old = [r["id"] for r in conn.execute("SELECT id FROM documents WHERE user_id = ? AND name = ?", (user_id, name))]
        conn.execute(
            "INSERT INTO documents (id, user_id, name, size, status, created_at, updated_at) VALUES (?, ?, ?, ?, 'queued', ?, ?)",
            (doc_id, user_id, name, len(data), now, now),
        )
    for old_id in old:
        delete_document(user_id, old_id)
    return {"id": doc_id, "name": name, "size": len(data), "status": "queued", "replaced": bool(old)}


def delete_document(user_id: int, doc_id: str) -> bool:
    with _db() as conn:
        row = conn.execute("SELECT name FROM documents WHERE id = ? AND user_id = ?", (doc_id, user_id)).fetchone()
        if not row:
            return False
        conn.execute("DELETE FROM chunks WHERE doc_id = ?", (doc_id,))
        conn.execute("DELETE FROM documents WHERE id = ?", (doc_id,))
    _path(doc_id, row["name"]).unlink(missing_ok=True)
    _forget(user_id)
    return True


def reindex_document(user_id: int, doc_id: str) -> bool:
    with _db() as conn:
        cur = conn.execute(
            "UPDATE documents SET status = 'queued', error = NULL, updated_at = ? WHERE id = ? AND user_id = ?",
            (int(time.time()), doc_id, user_id),
        )
        return cur.rowcount > 0


def _set(doc_id: str, **fields: Any) -> None:
    fields["updated_at"] = int(time.time())
    with _db() as conn:
        conn.execute(
            f"UPDATE documents SET {', '.join(f'{k} = ?' for k in fields)} WHERE id = ?", (*fields.values(), doc_id)
        )


def _index_one(doc: sqlite3.Row) -> None:
    doc_id, user_id = doc["id"], doc["user_id"]
    _set(doc_id, status="indexing", error=None)
    try:
        parts = extract(doc["name"], _path(doc_id, doc["name"]).read_bytes())
        pieces = chunk(parts)
        if not pieces:
            raise ValueError("No text found (a scanned PDF or a picture? Run OCR on it first).")
        vectors = embed([text for _, text in pieces])
        with _db() as conn:
            if not conn.execute("SELECT 1 FROM documents WHERE id = ?", (doc_id,)).fetchone():
                return  # deleted while indexing
            conn.execute("DELETE FROM chunks WHERE doc_id = ?", (doc_id,))
            conn.executemany(
                "INSERT INTO chunks (doc_id, user_id, ord, page, text, embedding) VALUES (?, ?, ?, ?, ?, ?)",
                [(doc_id, user_id, i, page, text, vectors[i].tobytes()) for i, (page, text) in enumerate(pieces)],
            )
            conn.execute(
                "UPDATE documents SET status = 'ready', error = NULL, pages = ?, chunks = ?, model = ?, updated_at = ? WHERE id = ?",
                (sum(1 for p, _ in parts if p is not None), len(pieces), EMBED_MODEL, int(time.time()), doc_id),
            )
    except Exception as err:  # noqa: BLE001 - shown in Settings > Documents
        msg = str(err)
        if "Connection" in type(err).__name__ or "connect" in msg.lower():
            msg = f"The embedding server ({EMBED_BASE_URL}) is not reachable: {msg}"
        _set(doc_id, status="error", error=msg[:500])
    finally:
        _forget(user_id)


_index_lock = threading.Lock()


def index_pending() -> int:
    """Index every queued document (one at a time). Returns how many were processed."""
    done = 0
    with _index_lock:
        while True:
            with _db() as conn:
                doc = conn.execute(
                    "SELECT * FROM documents WHERE status = 'queued' ORDER BY created_at LIMIT 1"
                ).fetchone()
            if not doc:
                return done
            _index_one(doc)
            done += 1


def requeue_on_start() -> int:
    """At server start: documents interrupted while indexing, or embedded by another model."""
    with _db() as conn:
        cur = conn.execute(
            "UPDATE documents SET status = 'queued' WHERE status = 'indexing' "
            "OR (status = 'ready' AND COALESCE(model, '') != ?)",
            (EMBED_MODEL,),
        )
        return cur.rowcount


_wake = asyncio.Event()


def wake_indexer() -> None:
    _wake.set()


async def indexer() -> None:
    """Background task (api.py lifespan): indexes uploads as they come."""
    requeue_on_start()
    while True:
        try:
            await asyncio.to_thread(index_pending)
        except Exception:  # noqa: BLE001 - keep the task alive
            pass
        try:
            await asyncio.wait_for(_wake.wait(), timeout=60)
        except asyncio.TimeoutError:
            pass
        _wake.clear()


# ---------------------------------------------------------------- search
_cache: dict[int, tuple[np.ndarray, np.ndarray]] = {}  # user_id -> (chunk ids, vectors)
_cache_lock = threading.Lock()


def _forget(user_id: int) -> None:
    with _cache_lock:
        _cache.pop(user_id, None)


def _vectors(user_id: int) -> tuple[np.ndarray, np.ndarray]:
    with _cache_lock:
        if user_id in _cache:
            return _cache[user_id]
    with _db() as conn:
        rows = conn.execute(
            "SELECT c.id, c.embedding FROM chunks c JOIN documents d ON d.id = c.doc_id "
            "WHERE c.user_id = ? AND d.status = 'ready' AND d.model = ?",
            (user_id, EMBED_MODEL),
        ).fetchall()
    ids = np.array([r["id"] for r in rows], dtype=np.int64)
    vecs = np.vstack([np.frombuffer(r["embedding"], dtype=np.float32) for r in rows]) if rows else np.zeros((0, 1), np.float32)
    with _cache_lock:
        _cache[user_id] = (ids, vecs)
    return ids, vecs


def _fts_query(query: str) -> str:
    words = re.findall(r"\w+", query.lower())
    return " OR ".join(f'"{w}"' for w in words[:30])


def search(user_id: int, query: str, k: int = 6, doc_ids: list[str] | None = None) -> list[dict]:
    """Best chunks for the query: [{doc_id, name, page, ord, text, score}]."""
    query = query.strip()
    if not query:
        return []
    k = max(1, min(k, 20))
    pool = max(k * 5, 30)
    ranks: dict[int, float] = {}  # chunk id -> reciprocal rank fusion score

    ids, vecs = _vectors(user_id)
    if len(ids):
        sims = vecs @ embed([query])[0]
        for rank, i in enumerate(np.argsort(-sims)[:pool]):
            ranks[int(ids[i])] = ranks.get(int(ids[i]), 0) + 1 / (60 + rank)
    match = _fts_query(query)
    with _db() as conn:
        if match:
            rows = conn.execute(
                "SELECT c.id FROM chunks_fts f JOIN chunks c ON c.id = f.rowid JOIN documents d ON d.id = c.doc_id "
                "WHERE chunks_fts MATCH ? AND c.user_id = ? AND d.status = 'ready' ORDER BY bm25(chunks_fts) LIMIT ?",
                (match, user_id, pool),
            ).fetchall()
            for rank, r in enumerate(rows):
                ranks[r["id"]] = ranks.get(r["id"], 0) + 1 / (60 + rank)
        if not ranks:
            return []
        best = sorted(ranks, key=ranks.get, reverse=True)
        found = {
            r["id"]: r
            for r in conn.execute(
                f"SELECT c.id, c.doc_id, c.ord, c.page, c.text, d.name FROM chunks c JOIN documents d ON d.id = c.doc_id "
                f"WHERE c.id IN ({','.join('?' * len(best))})",
                best,
            )
        }
    out = []
    for cid in best:
        r = found.get(cid)
        if r and (not doc_ids or r["doc_id"] in doc_ids):
            out.append({"doc_id": r["doc_id"], "name": r["name"], "page": r["page"], "ord": r["ord"],
                        "text": r["text"], "score": round(ranks[cid], 4)})
        if len(out) == k:
            break
    return out


def find_document(user_id: int, name_or_id: str) -> dict | None:
    """A ready document by id, exact name, or the one name that contains the text."""
    docs = ready_documents(user_id)
    key = name_or_id.strip().lower()
    for d in docs:
        if d["id"] == name_or_id or d["name"].lower() == key:
            return d
    matches = [d for d in docs if key and key in d["name"].lower()]
    return matches[0] if len(matches) == 1 else None


def read_chunks(doc_id: str, start: int, count: int) -> list[dict]:
    with _db() as conn:
        rows = conn.execute(
            "SELECT ord, page, text FROM chunks WHERE doc_id = ? AND ord >= ? ORDER BY ord LIMIT ?",
            (doc_id, max(0, start), max(1, min(count, 10))),
        )
        return [dict(r) for r in rows]


def format_hits(hits: list[dict]) -> str:
    if not hits:
        return "No matching passage in the document library."
    blocks = []
    for h in hits:
        where = f", page {h['page']}" if h["page"] else ""
        blocks.append(f"[{h['name']}{where} | chunk {h['ord']}]\n{h['text']}")
    return "\n\n---\n\n".join(blocks)


if __name__ == "__main__":  # quick check: uv run rag.py
    print(json.dumps(check_embeddings(), indent=2))
