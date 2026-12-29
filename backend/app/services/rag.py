from __future__ import annotations

import hashlib
import json
import math
import re
import sqlite3
import time
import unicodedata
import uuid
from collections import Counter

from app.config import settings
from app.schemas import DocumentPage, RagCitation, RagQueryResponse

VECTOR_DIM = 128
RRF_K = 60
CHUNK_SIZE = 550
CHUNK_OVERLAP = 60
_STOPWORDS = {
    "là", "và", "của", "cho", "trong", "với", "các", "một", "những", "được", "này", "đó",
    "như", "khi", "để", "từ", "tại", "về", "có", "không", "hay", "hoặc", "nhưng", "vì",
    "the", "and", "for", "with", "that", "this", "from", "are", "was", "were", "what", "how",
    "which", "where", "who", "does", "about", "into", "your", "can", "will", "bao", "nhieu", "nao",
    "gì", "nào", "nhiêu", "làm", "sao", "ở", "đâu", "ai", "bằng",
}


def _strip_accents(text: str) -> str:
    nfkd = unicodedata.normalize("NFKD", text.replace("đ", "d").replace("Đ", "D"))
    return "".join(ch for ch in nfkd if not unicodedata.combining(ch))


def _tokenize(text: str) -> list[str]:
    lowered = text.lower()
    raw = re.findall(r"[a-z0-9à-ỹ]+", lowered)
    tokens: list[str] = []
    for t in raw:
        if len(t) <= 1 or t in _STOPWORDS:
            continue
        tokens.append(t)
        ascii_t = _strip_accents(t)
        if ascii_t != t and len(ascii_t) > 1 and ascii_t not in _STOPWORDS:
            tokens.append(ascii_t)
    return tokens


def chunk_pages(pages: list[DocumentPage]) -> list[tuple[int, int, str]]:
    """Split pages into overlapping chunks while preserving 1-indexed page numbers."""
    out: list[tuple[int, int, str]] = []
    idx = 0
    for page in pages:
        text = re.sub(r"\s+", " ", page.text).strip()
        if not text:
            continue
        if len(text) <= CHUNK_SIZE:
            out.append((page.page_number, idx, text))
            idx += 1
            continue
        start = 0
        while start < len(text):
            end = min(len(text), start + CHUNK_SIZE)
            if end < len(text):
                space = text.rfind(" ", start + CHUNK_SIZE // 2, end)
                if space > start:
                    end = space
            snippet = text[start:end].strip()
            if len(snippet) >= 20:
                out.append((page.page_number, idx, snippet))
                idx += 1
            if end >= len(text):
                break
            start = max(end - CHUNK_OVERLAP, start + 1)
    return out


def embed_text(text: str) -> list[float]:
    # shortcut: deterministic hashed n-gram vector when offline; upgrade to gemini-embedding-001 when GEMINI_API_KEY is configured
    if settings.live_gemini_enabled:
        try:
            from google import genai  # type: ignore[import-not-found]

            client = genai.Client(api_key=settings.gemini_api_key)
            resp = client.models.embed_content(model=settings.gemini_embedding_model, contents=text)
            vals = list(resp.embeddings[0].values)
            if vals:
                return vals
        except Exception:
            pass

    vec = [0.0] * VECTOR_DIM
    norm_text = _strip_accents(text.lower())
    tokens = _tokenize(text)
    feats = list(tokens) + [norm_text[i : i + 4] for i in range(0, max(0, len(norm_text) - 3), 3)]
    for f in feats:
        h = int(hashlib.blake2b(f.encode("utf-8"), digest_size=4).hexdigest(), 16)
        bucket = h % VECTOR_DIM
        sign = 1.0 if (h >> 8) & 1 else -1.0
        vec[bucket] += sign
    norm = math.sqrt(sum(v * v for v in vec)) or 1.0
    return [round(v / norm, 5) for v in vec]


def _cosine(a: list[float], b: list[float]) -> float:
    if not a or not b or len(a) != len(b):
        return 0.0
    dot = sum(x * y for x, y in zip(a, b))
    na = math.sqrt(sum(x * x for x in a))
    nb = math.sqrt(sum(y * y for y in b))
    return dot / (na * nb) if na and nb else 0.0


def replace_document_chunks(
    conn: sqlite3.Connection,
    *,
    org_id: str,
    document_id: str,
    pages: list[DocumentPage],
) -> int:
    conn.execute("DELETE FROM document_chunks WHERE org_id = ? AND document_id = ?", (org_id, document_id))
    chunks = chunk_pages(pages)
    rows = [
        (
            f"chk-{uuid.uuid4().hex[:10]}",
            org_id,
            document_id,
            pg,
            c_idx,
            content,
            json.dumps(embed_text(content)),
        )
        for pg, c_idx, content in chunks
    ]
    conn.executemany(
        """
        INSERT INTO document_chunks (id, org_id, document_id, page_number, chunk_index, content, vector_json)
        VALUES (?, ?, ?, ?, ?, ?, ?)
        """,
        rows,
    )
    return len(rows)


def backfill_missing_chunks(conn: sqlite3.Connection) -> None:
    missing = conn.execute(
        """
        SELECT d.id, d.org_id FROM documents d
        WHERE NOT EXISTS (SELECT 1 FROM document_chunks c WHERE c.document_id = d.id)
        """
    ).fetchall()
    for row in missing:
        pages_raw = conn.execute(
            "SELECT page_number, text FROM document_pages WHERE document_id = ? ORDER BY page_number",
            (row["id"],),
        ).fetchall()
        pages = [DocumentPage(page_number=p["page_number"], text=p["text"]) for p in pages_raw]
        if pages:
            replace_document_chunks(conn, org_id=row["org_id"], document_id=row["id"], pages=pages)


def hybrid_search(
    conn: sqlite3.Connection,
    *,
    org_id: str,
    query: str,
    top_k: int = 5,
    document_id: str | None = None,
) -> list[RagCitation]:
    if document_id:
        rows = conn.execute(
            """
            SELECT c.id, c.document_id, c.page_number, c.content, c.vector_json, d.filename
            FROM document_chunks c
            JOIN documents d ON d.id = c.document_id
            WHERE c.org_id = ? AND c.document_id = ?
            """,
            (org_id, document_id),
        ).fetchall()
    else:
        rows = conn.execute(
            """
            SELECT c.id, c.document_id, c.page_number, c.content, c.vector_json, d.filename
            FROM document_chunks c
            JOIN documents d ON d.id = c.document_id
            WHERE c.org_id = ?
            """,
            (org_id,),
        ).fetchall()

    if not rows:
        return []

    q_tokens = _tokenize(query)
    q_token_set = set(q_tokens)
    q_vec = embed_text(query)

    docs_tokens = [_tokenize(r["content"]) for r in rows]
    n_docs = len(rows)
    avgdl = sum(len(t) for t in docs_tokens) / max(n_docs, 1)
    df: Counter[str] = Counter()
    for toks in docs_tokens:
        for t in set(toks):
            df[t] += 1

    k1, b = 1.5, 0.75
    scored: list[tuple[dict, float, float]] = []
    for r, toks in zip(rows, docs_tokens):
        tf = Counter(toks)
        dl = len(toks) or 1
        bm25 = 0.0
        for qt in q_token_set:
            f = tf.get(qt, 0)
            if f > 0:
                idf = math.log((n_docs - df[qt] + 0.5) / (df[qt] + 0.5) + 1.0)
                bm25 += idf * (f * (k1 + 1.0)) / (f + k1 * (1.0 - b + b * dl / (avgdl or 1.0)))
        vec_score = max(0.0, _cosine(q_vec, json.loads(r["vector_json"])))
        scored.append((dict(r), bm25, vec_score))

    kw_order = sorted(range(n_docs), key=lambda i: scored[i][1], reverse=True)
    vec_order = sorted(range(n_docs), key=lambda i: scored[i][2], reverse=True)
    kw_rank = {i: rank + 1 for rank, i in enumerate(kw_order) if scored[i][1] > 0}
    vec_rank = {i: rank + 1 for rank, i in enumerate(vec_order) if scored[i][2] > 0}

    fused: list[RagCitation] = []
    for i, (r, bm25, vec_s) in enumerate(scored):
        rrf = 0.0
        if i in kw_rank:
            rrf += 1.0 / (RRF_K + kw_rank[i])
        if i in vec_rank:
            rrf += 1.0 / (RRF_K + vec_rank[i])
        if rrf == 0.0:
            continue
        fused.append(
            RagCitation(
                chunk_id=r["id"],
                document_id=r["document_id"],
                filename=r["filename"],
                page_number=r["page_number"],
                snippet=r["content"],
                rrf_score=round(rrf, 5),
                bm25_score=round(bm25, 3),
                vector_score=round(vec_s, 3),
            )
        )

    fused.sort(key=lambda c: (c.rrf_score, c.bm25_score, c.vector_score), reverse=True)
    return fused[:top_k]


def answer_rag_query(
    conn: sqlite3.Connection,
    *,
    org_id: str,
    query: str,
    top_k: int = 5,
    document_id: str | None = None,
) -> RagQueryResponse:
    started = time.perf_counter()
    citations = hybrid_search(conn, org_id=org_id, query=query, top_k=top_k, document_id=document_id)

    # Anti-hallucination gate: require meaningful lexical or strong vector evidence inside tenant
    best_bm25 = max((c.bm25_score for c in citations), default=0.0)
    best_vec = max((c.vector_score for c in citations), default=0.0)
    has_evidence = bool(citations) and (best_bm25 >= 0.4 or best_vec >= 0.35)

    if not has_evidence:
        elapsed_ms = max(5, int((time.perf_counter() - started) * 1000))
        return RagQueryResponse(
            org_id=org_id,
            query=query,
            answer=(
                "Insufficient evidence in this workspace's documents to answer reliably. "
                "I refused to speculate to avoid hallucinations. Try uploading the relevant document or refining keywords."
            ),
            grounded=False,
            citations=[],
            latency_ms=elapsed_ms,
            model_name="grounded-abstention-gate",
        )

    # Live Gemini grounded answer when API key is configured
    if settings.live_gemini_enabled:
        try:
            from google import genai  # type: ignore[import-not-found]

            context_blocks = "\n\n".join(
                f"[{c.filename} · P{c.page_number}]\n{c.snippet}" for c in citations
            )
            prompt = (
                "Answer ONLY from the provided sources below. Cite every claim inline using "
                "[filename · P{page}]. If insufficient, state clearly that evidence is missing.\n\n"
                f"Question: {query}\n\nSources:\n{context_blocks}"
            )
            client = genai.Client(api_key=settings.gemini_api_key)
            inter = client.interactions.create(model=settings.gemini_model, input=prompt)
            elapsed_ms = max(5, int((time.perf_counter() - started) * 1000))
            return RagQueryResponse(
                org_id=org_id,
                query=query,
                answer=(inter.output_text or "").strip(),
                grounded=True,
                citations=citations,
                latency_ms=elapsed_ms,
                model_name=settings.gemini_model,
            )
        except Exception:
            pass

    # Deterministic extractive synthesis strictly grounded in retrieved chunks
    relevant = [c for c in citations if c.bm25_score >= 0.2 or c.vector_score >= 0.25][:3] or citations[:2]
    lines = ["Based on the retrieved excerpts in this organization:"]
    for c in relevant:
        compact = c.snippet[:260].rstrip()
        if len(c.snippet) > 260:
            compact += "…"
        lines.append(f"• {compact} [{c.filename} · P{c.page_number}]")

    elapsed_ms = max(8, int((time.perf_counter() - started) * 1000))
    return RagQueryResponse(
        org_id=org_id,
        query=query,
        answer="\n".join(lines),
        grounded=True,
        citations=relevant,
        latency_ms=elapsed_ms,
        model_name="hybrid-rrf-extractive-v1",
    )
