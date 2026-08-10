from __future__ import annotations

import os


SERVICE_NAME = "webnovel-writer"
ACCOUNT_NAME = "deepseek-api-key"
EMBEDDING_ACCOUNT_NAME = "embedding-api-key"
RERANK_ACCOUNT_NAME = "rerank-api-key"


class SecretStoreError(RuntimeError):
    pass


def _get_secret(account: str, env_name: str) -> str:
    env_value = os.environ.get(env_name, "").strip()
    if env_value:
        return env_value
    try:
        import keyring

        return str(keyring.get_password(SERVICE_NAME, account) or "").strip()
    except Exception:
        return ""


def _set_secret(account: str, value: str, label: str) -> None:
    value = value.strip()
    if not value:
        raise SecretStoreError(f"{label} API Key 不能为空")
    try:
        import keyring

        keyring.set_password(SERVICE_NAME, account, value)
    except Exception as exc:
        raise SecretStoreError(f"系统凭据库不可用: {exc}") from exc


def get_api_key() -> str:
    return _get_secret(ACCOUNT_NAME, "DEEPSEEK_API_KEY")


def set_api_key(value: str) -> None:
    _set_secret(ACCOUNT_NAME, value, "DeepSeek")


def get_embedding_api_key() -> str:
    return _get_secret(EMBEDDING_ACCOUNT_NAME, "EMBED_API_KEY")


def set_embedding_api_key(value: str) -> None:
    _set_secret(EMBEDDING_ACCOUNT_NAME, value, "Embedding")


def get_rerank_api_key() -> str:
    return _get_secret(RERANK_ACCOUNT_NAME, "RERANK_API_KEY")


def set_rerank_api_key(value: str) -> None:
    _set_secret(RERANK_ACCOUNT_NAME, value, "Rerank")
