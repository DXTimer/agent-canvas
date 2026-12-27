export type OpenRouterImageRequest = {
  prompt: string;
  model?: string;
  resolution?: "1K" | "2K" | "4K";
  aspectRatio?:
    | "1:1"
    | "1:2"
    | "2:1"
    | "2:3"
    | "3:2"
    | "3:4"
    | "4:3"
    | "4:5"
    | "5:4"
    | "9:16"
    | "16:9"
    | "9:19.5"
    | "19.5:9"
    | "9:20"
    | "20:9"
    | "9:21"
    | "21:9"
    | "auto";
  n?: number;
  seed?: number;
  inputReferences?: OpenRouterImageReference[];
};

export type OpenRouterImageReference = {
  type: "image_url";
  image_url: {
    url: string;
  };
};

export type OpenRouterGeneratedImage = {
  b64Json: string;
  mediaType: string;
};

export type OpenRouterImageResult = {
  images: OpenRouterGeneratedImage[];
  usage?: Record<string, unknown>;
};

type FetchLike = typeof fetch;

const defaultModel = "bytedance-seed/seedream-4.5";

export async function generateOpenRouterImages(
  request: OpenRouterImageRequest,
  options: { apiKey?: string; fetcher?: FetchLike } = {},
): Promise<OpenRouterImageResult> {
  const apiKey = options.apiKey ?? process.env.OPENROUTER_API_KEY;
  if (!apiKey) {
    throw new Error("OPENROUTER_API_KEY is required to run image generation.");
  }
  const response = await (options.fetcher ?? fetch)("https://openrouter.ai/api/v1/images", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
      "HTTP-Referer": "http://127.0.0.1:5283",
      "X-Title": "Agent Canvas",
    },
    body: JSON.stringify({
      model: request.model ?? process.env.OPENROUTER_IMAGE_MODEL ?? defaultModel,
      prompt: request.prompt,
      resolution: request.resolution,
      aspect_ratio: request.aspectRatio,
      n: request.n,
      seed: request.seed,
      input_references: request.inputReferences,
    }),
  });

  const text = await response.text();
  const body = parseOpenRouterJson(text);
  if (!response.ok) {
    throw new Error(openRouterErrorMessage(body, response.status, response.statusText));
  }
  const data = Array.isArray(body.data) ? body.data : [];
  const images = data
    .map((item) => imageFromOpenRouterData(item))
    .filter((image): image is OpenRouterGeneratedImage => Boolean(image));
  if (images.length === 0) throw new Error("OpenRouter returned no generated images.");
  return {
    images,
    usage: recordValue(body.usage),
  };
}

function imageFromOpenRouterData(value: unknown): OpenRouterGeneratedImage | undefined {
  const record = recordValue(value);
  const b64Json = typeof record.b64_json === "string" ? record.b64_json : "";
  if (!b64Json) return undefined;
  return {
    b64Json,
    mediaType: typeof record.media_type === "string" ? record.media_type : "image/png",
  };
}

function parseOpenRouterJson(text: string): Record<string, unknown> {
  try {
    return recordValue(JSON.parse(text));
  } catch {
    return { error: { message: text || "OpenRouter returned a non-JSON response." } };
  }
}

function openRouterErrorMessage(body: Record<string, unknown>, status: number, statusText: string) {
  const error = recordValue(body.error);
  const message = typeof error.message === "string" ? error.message : "";
  return `OpenRouter image generation failed (${status} ${statusText})${message ? `: ${message}` : ""}`;
}

function recordValue(value: unknown) {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}
