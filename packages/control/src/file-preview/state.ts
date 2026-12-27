export type FilePreviewContentState<T> =
  | { phase: "idle" }
  | {
      phase: "loading" | "regenerating";
      requestId: string;
      previous?: T;
    }
  | {
      phase: "ready";
      value: T;
    }
  | {
      phase: "error";
      message: string;
      retryable: boolean;
      previous?: T;
    };

export type FilePreviewContentEvent<T> =
  | {
      type: "begin";
      requestId: string;
      operation: "load" | "regenerate";
    }
  | {
      type: "resolved";
      requestId: string;
      value: T;
    }
  | {
      type: "rejected";
      requestId: string;
      message: string;
      retryable?: boolean;
    }
  | { type: "reset" };

export function reduceFilePreviewContentState<T>(
  state: FilePreviewContentState<T>,
  event: FilePreviewContentEvent<T>,
): FilePreviewContentState<T> {
  if (event.type === "reset") return { phase: "idle" };
  if (event.type === "begin") {
    const requestId = event.requestId.trim();
    if (!requestId) throw new Error("Preview requests require an id.");
    const previous = valueFromState(state);
    return {
      phase: event.operation === "regenerate" ? "regenerating" : "loading",
      requestId,
      ...(previous === undefined ? {} : { previous }),
    };
  }
  if (
    (state.phase !== "loading" && state.phase !== "regenerating") ||
    state.requestId !== event.requestId
  ) {
    return state;
  }
  if (event.type === "resolved") return { phase: "ready", value: event.value };
  return {
    phase: "error",
    message: safeErrorMessage(event.message),
    retryable: event.retryable ?? true,
    ...(state.previous === undefined ? {} : { previous: state.previous }),
  };
}

function valueFromState<T>(state: FilePreviewContentState<T>) {
  if (state.phase === "ready") return state.value;
  if (state.phase === "loading" || state.phase === "regenerating" || state.phase === "error") {
    return state.previous;
  }
  return undefined;
}

function safeErrorMessage(value: string) {
  const normalized = value
    .replace(/[\0-\x1f\x7f]/g, " ")
    .trim()
    .slice(0, 500);
  return normalized || "Preview content is unavailable.";
}
