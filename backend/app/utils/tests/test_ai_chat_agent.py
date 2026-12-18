import json

import httpx
import pytest

from app.utils.ai_chat_agent import normalize_reasoning_effort, stream_response, with_instructions


def test_the_instructions_are_the_first_developer_message():
    # Never the `instructions` parameter: GPT-6.2 and later append it after
    # the input, outside the prompt cache (the cloud's withInstructions).
    items = [{"type": "message", "role": "user", "content": "hi"}]
    assert with_instructions("be brief", items) == [
        {"type": "message", "role": "developer", "content": [{"type": "input_text", "text": "be brief"}]},
        {"type": "message", "role": "user", "content": "hi"},
    ]
    assert with_instructions("", items) == items


def test_the_reasoning_efforts_every_current_model_takes():
    assert normalize_reasoning_effort(None) == "low"
    assert normalize_reasoning_effort("high") == "high"
    assert normalize_reasoning_effort(" xhigh ") == "xhigh"
    assert normalize_reasoning_effort("max") == "max"
    # No current model takes "minimal", which the settings offered until 2026-12-18.
    assert normalize_reasoning_effort("minimal") == "low"
    assert normalize_reasoning_effort("extreme") == "low"


@pytest.mark.asyncio
async def test_a_request_carries_the_instructions_in_its_input():
    sent: list[dict] = []

    def handler(request: httpx.Request) -> httpx.Response:
        sent.append(json.loads(request.content))
        done = {"type": "response.completed", "response": {"status": "completed", "output": [], "usage": {}}}
        return httpx.Response(200, text=f"data: {json.dumps(done)}\n\n", headers={"content-type": "text/event-stream"})

    async def ignore(_delta: str) -> None:
        return None

    async with httpx.AsyncClient(transport=httpx.MockTransport(handler)) as client:
        await stream_response(
            client=client,
            api_key="sk-test",
            model="gpt-6.3-astra",
            instructions="the scene guide",
            input_items=[{"type": "message", "role": "user", "content": "make a clock"}],
            tools=[],
            reasoning_effort="minimal",
            on_text_delta=ignore,
        )
    body = sent[0]
    assert "instructions" not in body
    assert body["input"][0] == {
        "type": "message",
        "role": "developer",
        "content": [{"type": "input_text", "text": "the scene guide"}],
    }
    assert body["reasoning"] == {"effort": "low"}
