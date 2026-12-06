"""接着上次的上下文继续聊（`code_agent.py` 自己不存历史，这个脚本负责存 + 接）

用法::

    python resume_code_agent.py                  # 接着 .tina/chat_sessions 里最近一次的会话
    python resume_code_agent.py --new            # 开一个新会话
    python resume_code_agent.py --from X.json    # 从指定文件恢复（payload 或裸 messages 列表都行）
    python resume_code_agent.py --list           # 列出已保存的会话
    python resume_code_agent.py --dry-run        # 只装载上下文、不启动 TUI（看恢复结果）

默认回退：`.tina/chat_sessions` 里没有会话时，用 `.tina/recovered/context-latest.json`
（从 logs/tina.log 的 400 错误里捞回来的完整上下文）。

退出时（含 Ctrl+C）会把整份上下文写进 `.tina/chat_sessions/<id>.json`。
"""

from __future__ import annotations

import argparse
import json
import os
import sys

ROOT = os.path.dirname(os.path.abspath(__file__))
# code_agent.py 里全是相对路径（"." / "tina.env" / "D:/development/projects/tina/little_toy"）
os.chdir(ROOT)
if ROOT not in sys.path:
    sys.path.insert(0, ROOT)

import code_agent as base  # noqa: E402  复用它的 tools / agent / team / TUI
from tina.utils.session_store import SessionStore  # noqa: E402

RECOVERED = os.path.join(ROOT, ".tina", "recovered", "context-latest.json")


def messages_from(path: str) -> list[dict]:
    """读消息列表：支持 payload（含 messages）或裸 list"""
    with open(path, encoding="utf-8") as handle:
        data = json.load(handle)
    if isinstance(data, list):
        return data
    return list(data.get("messages") or [])


def first_user_text(messages: list[dict]) -> str:
    for item in messages:
        if item.get("role") != "user":
            continue
        content = item.get("content")
        if isinstance(content, str) and content.strip():
            return content.strip().splitlines()[0][:40]
        if isinstance(content, list):
            for part in content:
                if part.get("type") == "text" and (part.get("text") or "").strip():
                    return part["text"].strip().splitlines()[0][:40]
    return "code_agent 会话"


def prepare(args) -> tuple[str, int, int]:
    """装载上下文，返回 (session_id, 原始条数, 实际装载条数)"""
    store = SessionStore(root=ROOT)
    sid = ""
    messages: list[dict] = []

    if args.list:
        metas = store.list_sessions()
        if not metas:
            print("（还没有保存过任何会话）")
        for meta in metas:
            print(f"{meta.id}  {meta.message_count:>5} 条  {meta.display_title}")
        return "", 0, 0

    if not args.new:
        if args.src:
            messages = messages_from(args.src)
            print(f"[resume] 从 {args.src} 恢复 {len(messages)} 条消息")
        else:
            meta = store.resolve("")
            if meta is not None:
                sid = meta.id
                messages = store.get_messages(sid)
                print(
                    f"[resume] 接着上次的会话 {sid}"
                    f"（{len(messages)} 条消息 · {meta.display_title}）"
                )
            elif os.path.isfile(RECOVERED):
                messages = messages_from(RECOVERED)
                print(
                    f"[resume] 没有已保存的会话，改用日志里恢复的上下文"
                    f"（{len(messages)} 条）"
                )

    loaded = 0
    if messages:
        base.magent.context_manager.set_raw_messages(messages)
        loaded = len(base.magent.context_manager.get_raw_messages())
        print(f"[resume] 上下文已装载 {loaded} 条（原始 {len(messages)} 条）")

    if not sid:
        sid = store.create(
            messages=base.magent.context_manager.get_raw_messages(),
            title=first_user_text(messages) or "code_agent 会话",
            title_auto=True,
        )
    return sid, len(messages), loaded


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="接着上次的上下文继续跑 code_agent")
    parser.add_argument("--from", dest="src", default=None, help="从指定 JSON 恢复")
    parser.add_argument("--new", action="store_true", help="开新会话")
    parser.add_argument("--list", action="store_true", help="列出已保存的会话")
    parser.add_argument(
        "--dry-run", action="store_true", help="只装载上下文，不启动 TUI"
    )
    args = parser.parse_args(argv)

    sid, raw, loaded = prepare(args)
    if args.list:
        return 0
    if args.dry_run:
        print(f"[dry-run] 会话 id={sid}，可用消息 {loaded} 条（原始 {raw} 条）")
        return 0

    print(f"[resume] 会话 {sid}，退出时自动保存到 .tina/chat_sessions/")
    app = base.TeamTUI(base.magent, base.team, max_tokens=1000000)
    try:
        app.run()
    finally:
        try:
            SessionStore(root=ROOT).save(
                sid, base.magent.context_manager.get_raw_messages()
            )
            print(f"\n[resume] 历史已保存：.tina/chat_sessions/{sid}.json")
        except Exception as error:  # noqa: BLE001 保存失败不该盖住退出
            print(f"\n[resume] 保存历史失败：{type(error).__name__}: {error}")
        base.team.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
