from langchain_core.messages import AIMessage

from rhizel_ai.config import Settings
from rhizel_ai.runtime.providers import cached_system, usage_entry
from rhizel_ai.runtime.redact import scrub_deep
from rhizel_ai.tools.mcp import bifrost_connection


def test_usage_includes_prompt_cache_tokens():
    msg = AIMessage(
        content="ok",
        usage_metadata={
            "input_tokens": 9000,
            "output_tokens": 200,
            "total_tokens": 9200,
            "input_token_details": {"cache_read": 7800, "cache_creation": 100},
        },
    )
    e = usage_entry(msg, node="triage", model="claude-haiku-5-5", latency_ms=12.5)
    assert (e.input_tokens, e.output_tokens, e.cache_read_tokens, e.cache_write_tokens) == (9000, 200, 7800, 100)
    assert e.wire()["cacheReadTokens"] == 7800


def test_system_prompt_is_marked_for_caching():
    msg = cached_system("You are Rhizel's RCA agent.")
    assert msg.content[0]["cache_control"] == {"type": "ephemeral"}


def test_scrubs_nested_values():
    out = scrub_deep({"headers": {"authorization": "Bearer abcdefghijklmnopqrstuvwxyz"}, "list": ["password=hunter22"]})
    assert "abcdefghijklmnop" not in str(out) and "hunter22" not in str(out)


def test_bifrost_mcp_connection_uses_the_virtual_key():
    s = Settings(service_token="t", bifrost_mcp_url="https://bifrost.test/mcp", bifrost_virtual_key="vk-test")
    conn = bifrost_connection(s)
    assert conn["transport"] == "streamable_http"
    assert conn["headers"] == {"Authorization": "Bearer vk-test"}
    s2 = Settings(service_token="t", bifrost_mcp_url="https://bifrost.test/mcp", bifrost_virtual_key="vk-test", bifrost_vk_header="x-bf-vk")
    assert bifrost_connection(s2)["headers"] == {"x-bf-vk": "vk-test"}


def test_settings_never_print_secrets():
    s = Settings(service_token="super-secret-token", bifrost_virtual_key="vk-secret")
    assert "secret" not in repr(s)
