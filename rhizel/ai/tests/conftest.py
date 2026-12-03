import pytest

from rhizel_ai.client import InternalApi
from rhizel_ai.config import Settings

from .fake_backend import TOKEN, FakeBackend


@pytest.fixture
def backend() -> FakeBackend:
    return FakeBackend()


@pytest.fixture
def settings() -> Settings:
    return Settings(rhizel_url="http://rhizel.test", service_token=TOKEN, worker_id="w1", heartbeat_seconds=1, poll_seconds=0)


def make_api(backend: FakeBackend, worker_id: str = "w1") -> InternalApi:
    return InternalApi("http://rhizel.test", TOKEN, worker_id, transport=backend.transport(), retries=0)


@pytest.fixture
async def api(backend: FakeBackend):
    client = make_api(backend)
    yield client
    await client.aclose()
