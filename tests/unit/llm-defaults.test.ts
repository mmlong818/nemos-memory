import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { makeProvider } from "../../src/llm.js";

function captureRequest(t: TestContext, reply: unknown) {
  const requests: Array<{ url: string; body: Record<string, unknown> }> = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    requests.push({ url, body: JSON.parse(String(init.body)) });
    return Response.json(reply);
  });
  return requests;
}

test("Anthropic 默认使用 Fable 5.2，跳过思考块并拼接完整 JSON", async (t) => {
  const requests = captureRequest(t, {
    content: [
      { type: "thinking", thinking: "..." },
      { type: "text", text: '{"derived":' },
      { type: "text", text: "[]}" },
    ],
  });
  const provider = makeProvider({ provider: "anthropic", apiKey: "test" });
  assert.equal(await provider.chat("输出 JSON", "测试"), '{"derived":[]}');
  assert.equal(requests[0].url, "https://api.anthropic.com/v1/messages");
  assert.equal(requests[0].body.model, "claude-fable-5-2");
  assert.deepEqual(requests[0].body.output_config, { effort: "low" });
});

test("OpenAI 默认使用 GPT-6.3 Astra 并保留 JSON 模式", async (t) => {
  const requests = captureRequest(t, { choices: [{ message: { content: "{}" } }] });
  const provider = makeProvider({ provider: "openai", apiKey: "test" });
  assert.equal(await provider.chat("输出 JSON", "测试"), "{}");
  assert.equal(requests[0].url, "https://api.openai.com/v1/chat/completions");
  assert.equal(requests[0].body.model, "gpt-6.3-astra");
  assert.deepEqual(requests[0].body.response_format, { type: "json_object" });
});

test("显式指定的模型优先，其他 Claude 型号不附加 Fable 参数", async (t) => {
  const requests = captureRequest(t, { content: [{ text: "{}" }], choices: [{ message: { content: "{}" } }] });
  const claude = makeProvider({ provider: "anthropic", apiKey: "test", model: "claude-sonnet-5-5" });
  const gpt = makeProvider({ provider: "openai", apiKey: "test", model: "gpt-6-luna" });
  assert.equal(await claude.chat("输出 JSON", "测试"), "{}");
  assert.equal(await gpt.chat("输出 JSON", "测试"), "{}");
  assert.equal(requests[0].body.model, "claude-sonnet-5-5");
  assert.equal(requests[0].body.output_config, undefined);
  assert.equal(requests[1].body.model, "gpt-6-luna");
});
