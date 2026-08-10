from __future__ import annotations

from typing import Any, Awaitable, Callable, Protocol, TypeVar

from pydantic import BaseModel


T = TypeVar("T", bound=BaseModel)


class LLMProvider(Protocol):
    """Writer orchestration only depends on this narrow, tool-free model interface."""

    async def complete(self, **kwargs: Any) -> tuple[str, dict[str, Any]]: ...

    async def complete_json(self, schema: type[T], **kwargs: Any) -> tuple[T, dict[str, Any]]: ...

    async def stream(
        self,
        *,
        on_delta: Callable[[str], Awaitable[None]],
        **kwargs: Any,
    ) -> tuple[str, dict[str, Any]]: ...
