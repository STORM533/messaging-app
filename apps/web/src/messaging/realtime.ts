import { useCallback, useEffect, useRef, useState } from "react";

export function useRemoteTyping() {
  const [typing, setTyping] = useState("");
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const showTyping = useCallback((id: string, state: "start" | "stop") => {
    if (state === "stop") {
      setTyping((current) => (current === id ? "" : current));
      return;
    }
    clearTimeout(timer.current);
    setTyping(id);
    timer.current = setTimeout(() => setTyping(""), 2600);
  }, []);
  useEffect(() => () => clearTimeout(timer.current), []);
  return { typing, showTyping };
}

