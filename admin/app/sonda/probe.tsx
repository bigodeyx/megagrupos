"use client";

import { useSyncExternalStore } from "react";

const subscribe = () => () => {};

/** A client component, so the page really ships framework scripts that the CSP must allow. */
export function Probe() {
  // false while rendering on the server, true once the browser has hydrated the page.
  const hydrated = useSyncExternalStore(
    subscribe,
    () => true,
    () => false,
  );
  return <p id="hydrated">{hydrated ? "hidratado" : "aguardando"}</p>;
}
