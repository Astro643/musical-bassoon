// Client for the self-hosted agent model on Modal (behind
// llama-server's OpenAI-compatible /v1/chat/completions). This is the only
// agent backend: a cold start, timeout, or malformed response fails the
// call — callers must handle the error, there is no second provider.
//
// MODAL_LLM_URL        — the agent model, temperature 0.7
// MODAL_LLM_JSON_MODE  — "off" disables response_format json_object (escape
//                        hatch for llama-server builds that reject it)
// MODEL=gemini         — optional: route model calls to app/lib/gemini-llm.ts
//                        instead (temporary backend while Modal is unavailable)

import { geminiEnabled, geminiGenerateJson } from "./gemini-llm.ts"

const provider = () => (process.env.MODEL ?? "modal").toLowerCase()
const endpoint = () => (process.env.MODAL_LLM_URL ?? "").replace(/\/+$/, "")
const timeoutMs = () => Number(process.env.MODAL_LLM_TIMEOUT_MS ?? 300_000)
const jsonMode = () => process.env.MODAL_LLM_JSON_MODE !== "off"

export function modalLlmEnabled() {
  if (provider() === "gemini") return geminiEnabled()
  return !!endpoint()
}

// Which backend served model calls — recorded on trajectory logs so runs can
// be filtered by provider when harvesting fine-tuning data.
export function llmBackend() {
  return provider()
}

async function chatCompletion(
  url: string,
  prompt: string,
  system: string,
  temperature: number,
): Promise<unknown> {
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      messages: [
        { role: "system", content: system },
        { role: "user", content: prompt },
      ],
      temperature,
      max_tokens: 2048,
      ...(jsonMode() ? { response_format: { type: "json_object" } } : {}),
    }),
    signal: AbortSignal.timeout(timeoutMs()),
  })
  if (!res.ok) {
    throw new Error(`Modal LLM ${res.status}: ${(await res.text().catch(() => "")).slice(0, 300)}`)
  }
  const data = (await res.json()) as {
    choices?: { message?: { content?: string } }[]
  }
  const text = data.choices?.[0]?.message?.content?.trim() ?? ""
  if (!text) throw new Error("Modal LLM returned an empty response")
  // llama-server can wrap JSON in markdown fences despite the prompt.
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(text)
  return JSON.parse((fenced ? fenced[1] : text).trim()) as unknown
}

export async function modalGenerateJson<T>(prompt: string, system: string): Promise<T> {
  if (provider() === "gemini" && geminiEnabled()) return geminiGenerateJson<T>(prompt, system)
  return (await chatCompletion(endpoint(), prompt, system, 0.7)) as T
}
