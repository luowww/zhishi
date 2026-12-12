"""CET4 / CET6 / 考研 翻卡复习路由。"""

from __future__ import annotations

from typing import Any, Callable

from . import review_store, store


def build_routes(api) -> list[tuple[str, Callable, tuple[str, ...]]]:
    def list_decks() -> dict[str, Any]:
        return review_store.decks(api)

    def next_card(deck: str = "cet4") -> dict[str, Any]:
        return review_store.next_card(api, deck)

    def grade_card(body: dict) -> dict[str, Any]:
        return review_store.grade(
            api,
            deck_id=str(body.get("deck_id") or ""),
            word=str(body.get("word") or ""),
            rating=str(body.get("rating") or ""),
        )

    def create_deck(body: dict) -> dict:
        return review_store.create_deck(api, str(body.get("title") or ""))

    def get_settings() -> dict[str, Any]:
        return store.get_daily_settings(api)

    def set_settings(body: dict) -> dict[str, Any]:
        return store.set_daily_settings(
            api,
            goal=body.get("goal"),
            new_limit=body.get("new_limit"),
        )

    def add_card(body: dict) -> dict:
        return review_store.add_card(
            api,
            deck_id=str(body.get("deck_id") or ""),
            word=str(body.get("word") or ""),
            meaning=str(body.get("meaning") or ""),
            phonetic=str(body.get("phonetic") or ""),
            example=str(body.get("example") or ""),
        )

    return [
        ("/decks", list_decks, ("GET",)),
        ("/decks", create_deck, ("POST",)),
        ("/review/next", next_card, ("GET",)),
        ("/review/grade", grade_card, ("POST",)),
        ("/review/add", add_card, ("POST",)),
        ("/review/settings", get_settings, ("GET",)),
        ("/review/settings", set_settings, ("POST",)),
    ]
