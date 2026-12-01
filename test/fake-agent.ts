/**
 * A tiny fake "LLM API" (OpenAI-style chat completions over fetch) and an agent loop
 * that calls it and executes tools. No network: the fake LLM is a fetch function.
 */

export const API_KEY = "sk-test-abcdefghijklmnopqrstuvwxyz0123456789";
export const LLM_URL = "https://llm.test/v1/chat/completions";

type Msg = { role: string; content?: string | null; tool_calls?: ToolCall[]; tool_call_id?: string };
type ToolCall = { id: string; type: "function"; function: { name: string; arguments: string } };

export interface FakeLLM {
  fetch: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
  calls: number;
}

/** Fake LLM: asks for a tool call on the first turn, answers using the tool result on the second. */
export function fakeLLM(): FakeLLM {
  const state = { calls: 0 };
  const fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const req = new Request(input, init);
    state.calls++;
    if (req.headers.get("authorization") !== `Bearer ${API_KEY}`) {
      return Response.json({ error: { message: "bad key" } }, { status: 401 });
    }
    const body = (await req.json()) as { model: string; messages: Msg[] };
    const last = body.messages[body.messages.length - 1] as Msg;
    // Non-deterministic fields, like real APIs
    const base = {
      id: `chatcmpl-${crypto.randomUUID()}`,
      object: "chat.completion",
      created: Math.floor(Date.now() / 1000),
      model: body.model,
      usage: { prompt_tokens: 20 + body.messages.length, completion_tokens: 12 },
    };
    if (last.role === "tool") {
      const data = JSON.parse(last.content ?? "{}") as { city?: string; tempC?: number; error?: string };
      const content = data.error
        ? `Sorry, I could not get the weather: ${data.error}`
        : `It is ${data.tempC}°C in ${data.city}.`;
      return Response.json({ ...base, choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }] });
    }
    const city = /weather in (\w+)/i.exec(last.content ?? "")?.[1] ?? "Nowhere";
    const toolCall: ToolCall = {
      id: `call_${state.calls}`,
      type: "function",
      function: { name: "get_weather", arguments: JSON.stringify({ city }) },
    };
    return Response.json({
      ...base,
      choices: [{ index: 0, message: { role: "assistant", content: null, tool_calls: [toolCall] }, finish_reason: "tool_calls" }],
    });
  };
  return {
    fetch,
    get calls() {
      return state.calls;
    },
  };
}

export type Tools = Record<string, (args: { city: string }) => Promise<unknown>>;

export interface WeatherService {
  getWeather: (args: { city: string }) => Promise<{ city: string; tempC: number; conditions: string }>;
  calls: number;
}

export function weatherService(opts: { failFor?: string } = {}): WeatherService {
  const s = {
    calls: 0,
    getWeather: async (args: { city: string }) => {
      s.calls++;
      await new Promise((r) => setTimeout(r, 2));
      if (args.city === opts.failFor) {
        const err = new Error(`weather service unavailable for ${args.city}`) as Error & { code?: string };
        err.name = "ServiceError";
        err.code = "E_UNAVAILABLE";
        throw err;
      }
      return { city: args.city, tempC: args.city.length + 15, conditions: "sunny" };
    },
  };
  return s;
}

/** A minimal agent loop: LLM -> tool calls -> LLM -> final answer. */
export async function runAgent(opts: {
  fetch: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
  tools: Tools;
  question: string;
  model?: string;
}): Promise<{ answer: string; steps: number; requestIds: string[] }> {
  const messages: Msg[] = [
    { role: "system", content: "You are a weather bot." },
    { role: "user", content: opts.question },
  ];
  const requestIds: string[] = [];
  for (let step = 1; step <= 5; step++) {
    const requestId = crypto.randomUUID();
    requestIds.push(requestId);
    const res = await opts.fetch(LLM_URL, {
      method: "POST",
      headers: { "content-type": "application/json", authorization: `Bearer ${API_KEY}` },
      body: JSON.stringify({
        model: opts.model ?? "fake-model-1",
        messages,
        metadata: { request_id: requestId, sent_at: new Date().toISOString() },
      }),
    });
    if (!res.ok) throw new Error(`LLM error ${res.status}: ${await res.text()}`);
    const data = (await res.json()) as { choices: { message: Msg }[] };
    const msg = data.choices[0]?.message as Msg;
    messages.push(msg);
    if (!msg.tool_calls?.length) return { answer: msg.content ?? "", steps: step, requestIds };
    for (const call of msg.tool_calls) {
      const tool = opts.tools[call.function.name];
      let content: string;
      try {
        if (!tool) throw new Error(`unknown tool ${call.function.name}`);
        content = JSON.stringify(await tool(JSON.parse(call.function.arguments)));
      } catch (err) {
        content = JSON.stringify({ error: (err as Error).message });
      }
      messages.push({ role: "tool", tool_call_id: call.id, content });
    }
  }
  throw new Error("agent did not finish");
}

/** A fetch that fails the test if anything tries to reach the network during replay. */
export const noNetwork = async (input: string | URL | Request): Promise<Response> => {
  throw new Error(`network access attempted during replay: ${String(input instanceof Request ? input.url : input)}`);
};
