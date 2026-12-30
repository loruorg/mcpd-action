"""An agent for the workflows: one run that answers, and one whose tool fails with a hostile text."""

from mcpd import Mcpd, SpanKind

HOSTILE = """orders API did not answer | in 2s
::error::this must not be a command

# This must not be a heading
@octocat closes #1 </code></table> https://example.com ![x](https://example.com/x.png)"""


def answer(mcpd: Mcpd, tokens: int) -> None:
    with mcpd.span("chat", kind=SpanKind.MODEL_GENERATION) as call:
        call.set_model("gpt-4o-mini", provider="openai")
        call.set_input([{"role": "user", "content": "Where is order 7?"}])
        call.set_output("It arrives on Friday.")
        call.set_usage(input_tokens=tokens, output_tokens=40)


mcpd = Mcpd()
with mcpd.trace("support_agent") as run:
    run.set_input({"question": "Where is order 7?"})
    with mcpd.span("lookup_order", kind=SpanKind.TOOL_CALL) as tool:
        tool.set_input({"order": 7})
        tool.set_output({"arrives": "Friday"})
    answer(mcpd, 800)
    run.set_output("It arrives on Friday.")

try:
    with mcpd.trace("refund_agent"):
        answer(mcpd, 1200)
        with mcpd.span("lookup_order", kind=SpanKind.TOOL_CALL):
            raise TimeoutError(HOSTILE)
except TimeoutError:
    pass

if not mcpd.flush():
    raise SystemExit("the runs did not reach mcpd")
mcpd.shutdown()
