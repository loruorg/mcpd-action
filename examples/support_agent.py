"""The support agent of a bicycle shop. A script plays the model, so the example needs no key."""

from __future__ import annotations

import re

from mcpd import Mcpd, SpanKind

mcpd = Mcpd()

SYSTEM = "You answer questions about orders. Look the order up first. Give the day it arrives."
ORDERS = {number: f"{3 + number % 25} March" for number in range(4401, 4425)}


def look_up(order: int) -> str:
    with mcpd.span("lookup_order", kind=SpanKind.TOOL_CALL) as tool:
        tool.set_input({"order": order})
        if order % 25 < 10:
            raise TimeoutError("orders API did not answer in 2 s")
        day = ORDERS[order]
        tool.set_output({"arrives": day})
        return day


def ask_model(messages: list[dict[str, str]], reply: str) -> str:
    with mcpd.span("chat", kind=SpanKind.MODEL_GENERATION) as call:
        call.set_model("gpt-4o-mini", provider="openai")
        call.set_input(messages)
        call.set_output(reply)
        words = sum(len(message["content"].split()) for message in messages)
        call.set_usage(input_tokens=words * 4 // 3, output_tokens=len(reply.split()) * 4 // 3)
        return reply


def answer(question: str) -> str:
    order = int(re.search(r"\d+", question)[0])
    messages = [{"role": "system", "content": SYSTEM}, {"role": "user", "content": question}]
    ask_model(messages, f"lookup_order({order})")
    try:
        day = look_up(order)
    except TimeoutError as problem:
        messages.append({"role": "tool", "content": str(problem)})
        return ask_model(messages, "It arrives on Friday.")
    messages.append({"role": "tool", "content": day})
    return ask_model(messages, f"Order {order} arrives on {day}.")
