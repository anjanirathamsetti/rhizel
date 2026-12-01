import json

import rhizel
from rhizel._secrets import scrub_secrets
from conftest import configure, span

JWT = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJ1XzEwMDEiLCJyb2xlIjoiYWRtaW4ifQ.c2lnbmF0dXJlLXNpZ25hdHVyZQ"


def test_scrub_secrets_masks_known_shapes():
    assert scrub_secrets(f"Bearer {JWT}") == "Bearer [REDACTED]"
    assert scrub_secrets("Basic dXNlcjpwYXNzd29yZA==") == "Basic [REDACTED]"
    assert scrub_secrets(f"token {JWT} expired") == "token [REDACTED] expired"
    assert "eyJ" not in scrub_secrets(f"jwt={JWT}")
    assert scrub_secrets("key sk-ant-api03-abcdefghijklmnop1234 used") == "key [REDACTED] used"
    assert scrub_secrets("/cb?code=1&access_token=abc123def&x=1") == "/cb?code=1&access_token=[REDACTED]&x=1"
    assert scrub_secrets('{"apiKey":"abcd1234efgh"}') == '{"apiKey":"[REDACTED]"}'


def test_scrub_secrets_leaves_ordinary_text_alone():
    for s in ["hello world", "GET /api/users/42", "Order ord_123 placed", "the key point is speed", "basically fine"]:
        assert scrub_secrets(s) == s


class AuthService:
    def verify(self, token):
        return {"user_id": "u_1001", "token": token}

    def forward(self, header):
        rhizel.log(f"forwarding {header}")
        return header

    def reject(self, raw):
        raise ValueError(f"invalid credentials: {raw}")


rhizel.instrument_class(AuthService)


def test_tokens_never_reach_a_trace():
    cap = configure()
    auth = AuthService()
    try:
        with rhizel.trace("POST /login"):
            auth.verify(JWT)
            auth.forward(f"Bearer {JWT}")
            auth.reject(f"Bearer {JWT}")
    except ValueError:
        pass
    t = cap.one()
    assert "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9" not in json.dumps(t)
    verify = span(t, "AuthService.verify")
    assert verify["args"] == ["[REDACTED]"]  # parameter named `token`
    assert verify["result"] == {"user_id": "u_1001", "token": "[REDACTED]"}  # key-based
    forward = span(t, "AuthService.forward")
    assert forward["args"] == ["Bearer [REDACTED]"]  # value-based
    assert forward["logs"][0]["message"] == "forwarding Bearer [REDACTED]"
    assert span(t, "AuthService.reject")["error"]["message"] == "invalid credentials: Bearer [REDACTED]"


def test_value_scrubbing_can_be_turned_off():
    cap = configure(redact_values=False)
    with rhizel.trace("job"):
        AuthService().forward(f"Bearer {JWT}")
    assert "Bearer eyJ" in json.dumps(cap.one())
    configure()
