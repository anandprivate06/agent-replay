// Runnable example: a tiny agent loop recorded to and replayed from a cassette.
//
//   npm run build
//   node examples/weather-agent.mjs                          # replays the committed cassette
//   AGENT_REPLAY_MODE=record node examples/weather-agent.mjs # re-records it
//
// The "LLM API" here is a local fake so the example runs offline. With a real SDK you would
// pass `cassette.fetch` to the client instead, e.g. `new OpenAI({ fetch: cassette.fetch })`.
import { fileURLToPath } from "node:url";
import { withCassette } from "../dist/index.js";

const dir = fileURLToPath(new URL("./__cassettes__", import.meta.url));

/** Fake chat-completions endpoint: asks for a tool call, then answers with the tool result. */
async function fakeLlmApi(input, init) {
  const req = new Request(input, init);
  const { messages, model } = await req.json();
  const last = messages.at(-1);
  const common = { id: `chatcmpl-${crypto.randomUUID()}`, created: Math.floor(Date.now() / 1000), model, usage: { prompt_tokens: 30, completion_tokens: 10 } };
  if (last.role === "tool") {
    const w = JSON.parse(last.content);
    return Response.json({ ...common, choices: [{ message: { role: "assistant", content: `${w.city}: ${w.tempC}°C, ${w.conditions}.` } }] });
  }
  const city = /in (\w+)/.exec(last.content)?.[1] ?? "London";
  return Response.json({
    ...common,
    choices: [{ message: { role: "assistant", content: null, tool_calls: [{ id: "call_1", type: "function", function: { name: "get_weather", arguments: JSON.stringify({ city }) } }] } }],
  });
}

/** A "real" tool with side effects you don't want in tests. */
async function getWeather({ city }) {
  console.log(`  (tool really called for ${city})`);
  return { city, tempC: 14, conditions: "light rain" };
}

async function agent(fetchFn, tools, question) {
  const messages = [{ role: "user", content: question }];
  for (;;) {
    const res = await fetchFn("https://llm.example/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${process.env.FAKE_API_KEY ?? "sk-example-not-a-real-key-000000"}` },
      body: JSON.stringify({ model: "example-model", messages, metadata: { request_id: crypto.randomUUID() } }),
    });
    const msg = (await res.json()).choices[0].message;
    messages.push(msg);
    if (!msg.tool_calls) return msg.content;
    for (const call of msg.tool_calls) {
      const result = await tools[call.function.name](JSON.parse(call.function.arguments));
      messages.push({ role: "tool", tool_call_id: call.id, content: JSON.stringify(result) });
    }
  }
}

const answer = await withCassette(
  "weather-agent",
  {
    dir,
    // mode defaults to "auto" locally and "replay" when CI is set; AGENT_REPLAY_MODE overrides both
    fetch: fakeLlmApi,
    freeze: true, // frozen clock + seeded UUIDs: request ids are identical on replay
    match: { mode: "exact" },
  },
  async (cassette) => {
    const out = await agent(cassette.fetch, { get_weather: cassette.wrapTool("get_weather", getWeather) }, "What's the weather in London?");
    console.log(`mode=${cassette.mode} replayed=${cassette.stats.replayed} recorded=${cassette.stats.recorded}`);
    return out;
  },
);
console.log(`answer: ${answer}`);
