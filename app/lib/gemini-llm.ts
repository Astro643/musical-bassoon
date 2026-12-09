// Gemini backend for the agent model (MODEL=gemini). Server-side only —
// never surfaced on the site. Isolated in its own file so the modal backend
// in modal-llm.ts stays the default and this is trivially removable.
//
// GEMINI_API_KEY  — Google AI Studio key
// GEMINI_MODEL    — model name (default gemini-2.5-flash)

const timeoutMs = () => Number(process.env.MODAL_LLM_TIMEOUT_MS ?? 300_000)
const geminiModel = () => process.env.GEMINI_MODEL ?? "gemini-2.5-flash"

export function geminiEnabled() {
  return !!process.env.GEMINI_API_KEY
}

export async function geminiGenerateJson<T>(prompt: string, system: string): Promise<T> {
  const key = process.env.GEMINI_API_KEY ?? ""
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${geminiModel()}:generateContent?key=${key}`
  const res = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      system_instruction: { parts: [{ text: system }] },
      contents: [{ role: "user", parts: [{ text: prompt }] }],
      generationConfig: {
        temperature: 0.7,
        maxOutputTokens: 2048,
        responseMimeType: "application/json",
      },
    }),
    signal: AbortSignal.timeout(timeoutMs()),
  })
  if (!res.ok) {
    throw new Error(`Gemini ${res.status}: ${(await res.text().catch(() => "")).slice(0, 300)}`)
  }
  const data = (await res.json()) as {
    candidates?: { content?: { parts?: { text?: string }[] } }[]
  }
  const text = data.candidates?.[0]?.content?.parts?.map((p) => p.text ?? "").join("").trim() ?? ""
  if (!text) throw new Error("Gemini returned an empty response")
  const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(text)
  return JSON.parse((fenced ? fenced[1] : text).trim()) as T
}
