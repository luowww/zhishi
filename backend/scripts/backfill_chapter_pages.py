# -*- coding: utf-8 -*-
"""给已有的目录补算章节页码（可重复执行）。

模型从不填页码（实测 50 份目录 0 章有值），所以老目录要么重新抽一遍（费钱），
要么用这个脚本按标题匹配补上。

用法：
    python backend/scripts/backfill_chapter_pages.py --dry-run   # 只看会改什么
    python backend/scripts/backfill_chapter_pages.py             # 真写库
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from src.core.database import SessionLocal  # noqa: E402
from src.models import Document, DocumentLearningPath  # noqa: E402
from src.tools.learning_path_tools import (  # noqa: E402
    fill_chapter_pages,
    sanitize_chapter_pages,
)


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--dry-run", action="store_true", help="只打印，不写库")
    ap.add_argument("--doc", default="", help="只处理文档名包含这个串的（调试用）")
    args = ap.parse_args()

    db = SessionLocal()
    try:
        from src.core.storage import storage

        rows = db.query(DocumentLearningPath).all()
        names = {d.id: d.display_name for d in db.query(Document).all()}
        total_recs = 0
        changed_recs = 0
        total_chapters = 0
        filled_chapters = 0

        for rec in rows:
            name = names.get(rec.document_id) or ""
            if args.doc and args.doc not in name:
                continue
            if not name:
                continue  # 孤儿目录（文档已删）跳过
            total_recs += 1
            try:
                path = json.loads(rec.path_json or "{}")
            except ValueError:
                print(f"[跳过] {name[:36]}：path_json 坏了")
                continue
            chapters = [c for c in (path.get("chapters") or []) if isinstance(c, dict)]
            if not chapters:
                continue
            total_chapters += len(chapters)

            before = sum(
                1 for c in chapters if c.get("start_page") and c.get("end_page")
            )
            try:
                total_pages = len(list(storage.list_pages(rec.document_id)))
            except Exception:
                total_pages = 0

            filled = fill_chapter_pages(rec.document_id, path)
            dropped = sanitize_chapter_pages(path, total_pages)
            after = sum(
                1 for c in chapters if c.get("start_page") and c.get("end_page")
            )
            filled_chapters += after - before
            if after != before or dropped:
                changed_recs += 1
                print(
                    f"[{'dry' if args.dry_run else '写'}] {name[:34]:36} "
                    f"{before}→{after} 章有页码"
                    + (f"，丢掉 {len(dropped)} 章" if dropped else "")
                )
            if not args.dry_run and after != before:
                rec.path_json = json.dumps(path, ensure_ascii=False)
                db.add(rec)

        if not args.dry_run:
            db.commit()
        print()
        print(
            f"共 {total_recs} 份目录 / {total_chapters} 章，"
            f"改动 {changed_recs} 份，补了 {filled_chapters} 章页码"
            + ("（dry-run，未写库）" if args.dry_run else "")
        )
        return 0
    finally:
        db.close()


if __name__ == "__main__":
    raise SystemExit(main())
