"""LangGraph checkpoint store that saves through the backend's internal API.

The worker never connects to the database: checkpoints go to ``/api/internal/ai/checkpoints`` and the
backend stores them in ``ai_checkpoints`` / ``ai_checkpoint_writes``. That keeps the TypeScript backend
the only owner of the schema and works the same on embedded PGlite and RDS Postgres.

One thread per run (``thread_id`` = run id). The backend only accepts these calls from the worker that
holds the run's lease, so a worker that lost its run can't overwrite the new owner's state.
"""

from __future__ import annotations

import base64
import json
import random
from collections.abc import AsyncIterator, Iterator, Sequence
from typing import Any, Optional

from langchain_core.runnables import RunnableConfig
from langgraph.checkpoint.base import (
    WRITES_IDX_MAP,
    BaseCheckpointSaver,
    ChannelVersions,
    Checkpoint,
    CheckpointMetadata,
    CheckpointTuple,
    get_checkpoint_id,
    get_checkpoint_metadata,
)

from ..client import InternalApi
from ..contract import CheckpointPut, CheckpointWrite, CheckpointWritesRequest, StoredCheckpoint


def _b64(data: bytes) -> str:
    return base64.b64encode(data).decode("ascii")


def _json_safe(value: Any) -> dict[str, Any]:
    return json.loads(json.dumps(value, default=str))


class ApiCheckpointSaver(BaseCheckpointSaver[str]):
    """Async-only saver (the worker always runs graphs with ``astream``)."""

    def __init__(self, api: InternalApi, **kwargs: Any):
        super().__init__(**kwargs)
        self.api = api

    # ------------------------------------------------------------------ helpers

    def _tuple(self, stored: StoredCheckpoint, config: Optional[RunnableConfig] = None) -> CheckpointTuple:
        checkpoint: Checkpoint = self.serde.loads_typed((stored.type, base64.b64decode(stored.checkpoint)))
        configurable = {
            "thread_id": stored.thread_id,
            "checkpoint_ns": stored.checkpoint_ns,
            "checkpoint_id": stored.checkpoint_id,
        }
        pending = [
            (w.task_id, w.channel, self.serde.loads_typed((w.type, base64.b64decode(w.value))))
            for w in (stored.pending_writes or [])
        ]
        parent = (
            {"configurable": {**configurable, "checkpoint_id": stored.parent_checkpoint_id}}
            if stored.parent_checkpoint_id
            else None
        )
        return CheckpointTuple(
            config=config if config and get_checkpoint_id(config) else {"configurable": configurable},
            checkpoint=checkpoint,
            metadata=stored.metadata,  # type: ignore[arg-type]
            parent_config=parent,  # type: ignore[arg-type]
            pending_writes=pending,
        )

    # -------------------------------------------------------------------- async

    async def aget_tuple(self, config: RunnableConfig) -> Optional[CheckpointTuple]:
        c = config["configurable"]
        stored = await self.api.get_checkpoint(c["thread_id"], c.get("checkpoint_ns", ""), get_checkpoint_id(config))
        return self._tuple(stored, config) if stored else None

    async def alist(
        self,
        config: Optional[RunnableConfig],
        *,
        filter: Optional[dict[str, Any]] = None,
        before: Optional[RunnableConfig] = None,
        limit: Optional[int] = None,
    ) -> AsyncIterator[CheckpointTuple]:
        if not config:
            raise ValueError("listing checkpoints needs a thread_id (one thread per run)")
        c = config["configurable"]
        rows = await self.api.list_checkpoints(
            c["thread_id"],
            ns=c.get("checkpoint_ns"),
            before=get_checkpoint_id(before) if before else None,
            limit=limit,
        )
        for stored in rows:
            if filter and any(stored.metadata.get(k) != v for k, v in filter.items()):
                continue
            yield self._tuple(stored)

    async def aput(
        self,
        config: RunnableConfig,
        checkpoint: Checkpoint,
        metadata: CheckpointMetadata,
        new_versions: ChannelVersions,
    ) -> RunnableConfig:
        c = config["configurable"]
        thread_id, ns = c["thread_id"], c.get("checkpoint_ns", "")
        type_, data = self.serde.dumps_typed(checkpoint)
        await self.api.put_checkpoint(
            thread_id,
            CheckpointPut(
                checkpoint_ns=ns,
                checkpoint_id=checkpoint["id"],
                parent_checkpoint_id=c.get("checkpoint_id"),
                type=type_,
                checkpoint=_b64(data),
                metadata=_json_safe(get_checkpoint_metadata(config, metadata)),
            ),
        )
        return {"configurable": {"thread_id": thread_id, "checkpoint_ns": ns, "checkpoint_id": checkpoint["id"]}}

    async def aput_writes(
        self,
        config: RunnableConfig,
        writes: Sequence[tuple[str, Any]],
        task_id: str,
        task_path: str = "",
    ) -> None:
        c = config["configurable"]
        items = []
        for idx, (channel, value) in enumerate(writes):
            type_, data = self.serde.dumps_typed(value)
            items.append(
                CheckpointWrite(
                    task_id=task_id,
                    task_path=task_path,
                    idx=WRITES_IDX_MAP.get(channel, idx),
                    channel=channel,
                    type=type_,
                    value=_b64(data),
                )
            )
        if items:
            await self.api.put_writes(
                c["thread_id"],
                CheckpointWritesRequest(checkpoint_ns=c.get("checkpoint_ns", ""), checkpoint_id=c["checkpoint_id"], writes=items),
            )

    async def adelete_thread(self, thread_id: str) -> None:
        await self.api.delete_thread(thread_id)

    def get_next_version(self, current: Optional[str], channel: None) -> str:  # same scheme as InMemorySaver
        if current is None:
            current_v = 0
        elif isinstance(current, int):
            current_v = current
        else:
            current_v = int(str(current).split(".")[0])
        return f"{current_v + 1:032}.{random.random():016}"

    # --------------------------------------------------------------------- sync

    def get_tuple(self, config: RunnableConfig) -> Optional[CheckpointTuple]:
        raise NotImplementedError("ApiCheckpointSaver is async-only; run graphs with astream/ainvoke")

    def list(self, config: Optional[RunnableConfig], **kwargs: Any) -> Iterator[CheckpointTuple]:
        raise NotImplementedError("ApiCheckpointSaver is async-only; run graphs with astream/ainvoke")

    def put(self, config: RunnableConfig, checkpoint: Checkpoint, metadata: CheckpointMetadata, new_versions: ChannelVersions) -> RunnableConfig:
        raise NotImplementedError("ApiCheckpointSaver is async-only; run graphs with astream/ainvoke")

    def put_writes(self, config: RunnableConfig, writes: Sequence[tuple[str, Any]], task_id: str, task_path: str = "") -> None:
        raise NotImplementedError("ApiCheckpointSaver is async-only; run graphs with astream/ainvoke")
