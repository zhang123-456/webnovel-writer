from __future__ import annotations

import asyncio
import contextlib
import json
import shutil
from pathlib import Path
from typing import Any, Awaitable, Callable

import aiohttp

from .deepseek import DeepSeekClient, DeepSeekError
from .models import ProviderConfig
from .storage import WriterStore


class ClaudeBridgeError(DeepSeekError):
    def __init__(self, message: str, *, partial: bool = False):
        super().__init__(message)
        self.partial = partial


class ClaudeSDKBridgeClient(DeepSeekClient):
    """Tool-free bridge to the official Anthropic TypeScript SDK.

    The worker receives one request over stdin and emits JSONL over stdout. It is
    intentionally spawned per request: cancellation can terminate the whole
    process and no model session receives filesystem or shell capabilities.
    """

    def __init__(
        self,
        config: ProviderConfig,
        api_key: str,
        store: WriterStore,
        event_sink: Callable[[dict[str, Any]], Awaitable[None]] | None = None,
    ):
        super().__init__(config, api_key, store, event_sink=event_sink)
        self.node = shutil.which("node")
        self.worker = Path(__file__).resolve().parents[1] / "bridge" / "worker.mjs"
        if not self.node:
            raise ClaudeBridgeError("未找到 Node.js；Claude SDK Bridge 需要 Node.js 20+")
        if not self.worker.is_file():
            raise ClaudeBridgeError(f"Claude SDK Bridge worker 不存在：{self.worker}")

    async def _invoke(
        self,
        payload: dict[str, Any],
        *,
        on_delta: Callable[[str], Awaitable[None]] | None = None,
    ) -> tuple[str, str, dict[str, Any]]:
        process = await asyncio.create_subprocess_exec(
            self.node,
            str(self.worker),
            stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
        )
        content_parts: list[str] = []
        reasoning_parts: list[str] = []
        final_payload: dict[str, Any] = {}
        stderr_task = asyncio.create_task(process.stderr.read()) if process.stderr else None
        try:
            request = json.dumps({**payload, "api_key": self.api_key}, ensure_ascii=False).encode("utf-8") + b"\n"
            assert process.stdin is not None
            process.stdin.write(request)
            await process.stdin.drain()
            process.stdin.close()

            assert process.stdout is not None
            async for raw_line in process.stdout:
                try:
                    event = json.loads(raw_line.decode("utf-8"))
                except json.JSONDecodeError as exc:
                    raise ClaudeBridgeError("Claude SDK Bridge 返回了非法 JSONL") from exc
                event_type = str(event.get("type") or "")
                text = str(event.get("content") or "")
                if event_type == "content_delta" and text:
                    content_parts.append(text)
                    await self._emit(
                        "content_delta", workflow_id=payload["workflow_id"], task=payload["task"],
                        model=payload["model"], content=text, transport="claude_sdk_bridge",
                    )
                    if on_delta:
                        await on_delta(text)
                elif event_type == "reasoning_delta" and text:
                    reasoning_parts.append(text)
                    await self._emit(
                        "reasoning_delta", workflow_id=payload["workflow_id"], task=payload["task"],
                        model=payload["model"], content=text, transport="claude_sdk_bridge",
                    )
                elif event_type == "complete":
                    final_payload = event
                elif event_type == "error":
                    raise ClaudeBridgeError(text or "Claude SDK Bridge 请求失败", partial=bool(content_parts))

            return_code = await process.wait()
            stderr = (await stderr_task).decode("utf-8", errors="replace").strip() if stderr_task else ""
            if return_code != 0:
                raise ClaudeBridgeError(stderr[:500] or f"Claude SDK Bridge 退出码 {return_code}", partial=bool(content_parts))
            content = str(final_payload.get("content") or "").strip() or "".join(content_parts).strip()
            reasoning = str(final_payload.get("reasoning") or "").strip() or "".join(reasoning_parts).strip()
            if not content:
                raise ClaudeBridgeError("Claude SDK Bridge 未返回正文", partial=bool(content_parts))
            return content, reasoning, final_payload.get("usage") or {}
        except asyncio.CancelledError:
            process.terminate()
            await process.wait()
            raise
        finally:
            if process.returncode is None:
                process.kill()
                await process.wait()
            if stderr_task and not stderr_task.done():
                stderr_task.cancel()
                with contextlib.suppress(asyncio.CancelledError):
                    await stderr_task

    async def complete(
        self,
        *,
        messages: list[dict[str, str]],
        model: str,
        thinking: bool,
        json_mode: bool = False,
        max_tokens: int = 8192,
        task: str,
        project_root: str,
        prefix_id: str,
        workflow_id: str = "",
        is_warmup: bool = False,
    ) -> tuple[str, dict[str, Any]]:
        import time

        started = time.monotonic()
        last_error: Exception | None = None
        for attempt in range(3):
            try:
                await self._emit(
                    "request", workflow_id=workflow_id, task=task, model=model, attempt=attempt + 1,
                    thinking=thinking, json_mode=json_mode, warmup=is_warmup,
                    transport="claude_sdk_bridge",
                )
                content, reasoning, raw_usage = await asyncio.wait_for(
                    self._invoke({
                        "base_url": self.config.bridge_base_url,
                        "messages": messages, "model": model, "thinking": thinking,
                        "json_mode": json_mode, "max_tokens": max_tokens,
                        "task": task, "workflow_id": workflow_id,
                    }),
                    timeout=self.config.timeout_seconds,
                )
                if reasoning:
                    await self._emit(
                        "reasoning", workflow_id=workflow_id, task=task, model=model,
                        content=reasoning, transport="claude_sdk_bridge",
                    )
                await self._emit(
                    "response", workflow_id=workflow_id, task=task, model=model,
                    content=content, json_mode=json_mode, warmup=is_warmup,
                    transport="claude_sdk_bridge",
                )
                usage = self._usage(
                    raw_usage, model, project_root, task, prefix_id, workflow_id,
                    int((time.monotonic() - started) * 1000), is_warmup,
                )
                self.store.record_usage(usage)
                await self._emit("usage", **usage, transport="claude_sdk_bridge")
                return content, usage
            except (ClaudeBridgeError, asyncio.TimeoutError, aiohttp.ClientError) as exc:
                last_error = exc
                partial = isinstance(exc, ClaudeBridgeError) and exc.partial
                retry = attempt < 2 and not partial
                await self._emit(
                    "retry" if retry else "error", workflow_id=workflow_id, task=task,
                    model=model, attempt=attempt + 1, content=str(exc)[:500],
                    transport="claude_sdk_bridge",
                )
                if not retry:
                    break
                await asyncio.sleep(2 ** attempt)
        raise ClaudeBridgeError(str(last_error or "Claude SDK Bridge 请求失败"))

    async def stream(
        self,
        *,
        on_delta: Callable[[str], Awaitable[None]],
        **kwargs: Any,
    ) -> tuple[str, dict[str, Any]]:
        # The bridge always uses the SDK streaming API. complete() is reused with
        # a per-token callback while preserving identical retry/usage semantics.
        original_invoke = self._invoke

        async def invoke_with_delta(payload: dict[str, Any], *, on_delta_unused=None):
            return await original_invoke(payload, on_delta=on_delta)

        self._invoke = invoke_with_delta  # type: ignore[method-assign]
        try:
            kwargs.setdefault("max_tokens", 16_384)
            return await self.complete(**kwargs)
        finally:
            self._invoke = original_invoke  # type: ignore[method-assign]
