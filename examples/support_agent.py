"""The support agent of a bicycle shop. A script plays the model, so the example needs no key."""

from __future__ import annotations

import re
import time

from mcpd import Mcpd, SpanKind

mcpd = Mcpd()

SYSTEM = """You answer the customers of a bicycle shop. They ask about orders. Look the order up before you answer,
and give the day it arrives. Never guess a day. When the order is not in the system, ask for the number in the
confirmation mail. Refunds and complaints go to a person: say that you passed the question on."""
ORDERS = {number: f"{3 + number % 25} March" for number in range(4401, 4425)}


def look_up(order: int) -> str:
    with mcpd.span("lookup_order", kind=SpanKind.TOOL_CALL) as tool:
        tool.set_input({"order": order})
        if order % 25 < 10:
            time.sleep(2)
            raise TimeoutError("orders API did not answer in 2 s")
        time.sleep(0.05)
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
