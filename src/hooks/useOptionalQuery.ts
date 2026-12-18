import { useCallback, useEffect, useRef, useState } from "react";
import { useConvex } from "@backend";
import { isUnknownFunctionError } from "../lib/projects";
import { errorMessage } from "../lib/format";

type FunctionRef = { kind: string; path: string };

export type OptionalQuery<T> = {
  // "unsupported": the backend does not have this function yet; callers hide
  // the feature. "error": the function exists but failed; last data is kept.
  status: "idle" | "loading" | "ready" | "unsupported" | "error";
  data: T | undefined;
  error: string;
  reload: () => void;
};

// Polls a query that may not exist on the deployed backend. Never throws.
export function useOptionalQuery<T>(ref: FunctionRef, args: Record<string, unknown> | "skip", pollMs = 15000): OptionalQuery<T> {
  const client = useConvex();
  const key = args === "skip" ? "skip" : JSON.stringify(args);
  const [tick, setTick] = useState(0);
  const [state, setState] = useState<{ key: string; status: OptionalQuery<T>["status"]; data: T | undefined; error: string }>({
    key: "", status: "idle", data: undefined, error: "",
  });
  const argsRef = useRef(args);
  argsRef.current = args;
  const reload = useCallback(() => setTick((value) => value + 1), []);

  useEffect(() => {
    const current = argsRef.current;
    if (current === "skip") {
      setState({ key, status: "idle", data: undefined, error: "" });
      return;
    }
    let cancelled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    setState((previous) => previous.key === key ? previous : { key, status: "loading", data: undefined, error: "" });
    const load = async () => {
      clearTimeout(timer);
      try {
        const value = await client.query<T>(ref, current as never);
        if (!cancelled) setState({ key, status: "ready", data: value, error: "" });
      } catch (error) {
        if (cancelled) return;
        if (isUnknownFunctionError(error)) {
          setState({ key, status: "unsupported", data: undefined, error: "" });
          return; // no polling: the function will not appear without a deploy
        }
        setState((previous) => ({ key, status: "error", data: previous.key === key ? previous.data : undefined, error: errorMessage(error) }));
      }
      if (!cancelled && pollMs > 0) timer = setTimeout(load, document.visibilityState === "visible" ? pollMs : pollMs * 6);
    };
    void load();
    const onVisible = () => { if (document.visibilityState === "visible") void load(); };
    if (pollMs > 0) document.addEventListener("visibilitychange", onVisible);
    return () => {
      cancelled = true;
      clearTimeout(timer);
      if (pollMs > 0) document.removeEventListener("visibilitychange", onVisible);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [client, ref.path, key, tick, pollMs]);

  const matches = state.key === key;
  return {
    status: matches ? state.status : args === "skip" ? "idle" : "loading",
    data: matches ? state.data : undefined,
    error: matches ? state.error : "",
    reload,
  };
}
