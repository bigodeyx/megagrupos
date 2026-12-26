"use client";

import Script from "next/script";
import { useActionState, useCallback, useEffect, useRef, useState } from "react";
import { TURNSTILE_ACTION } from "@/lib/submissions/turnstile";
import { submitCommunity } from "./actions";

declare global {
  interface Window {
    turnstile?: {
      render: (element: HTMLElement, options: { sitekey: string; action: string }) => string;
      reset: (id: string) => void;
    };
  }
}

const field =
  "border-line focus:border-brand-500 focus:ring-brand-100 mt-1 block w-full rounded-xl border bg-white px-3 py-2.5 text-base outline-none focus:ring-4";

export function SubmissionForm({
  siteKey,
  categories,
}: {
  siteKey: string;
  categories: { slug: string; name: string }[];
}) {
  const [state, action, pending] = useActionState(submitCommunity, null);
  const [ready, setReady] = useState(false);
  const holder = useRef<HTMLDivElement>(null);
  const widget = useRef<string | null>(null);
  const markReady = useCallback(() => setReady(true), []);

  useEffect(() => {
    if (ready && holder.current && widget.current === null && window.turnstile) {
      widget.current = window.turnstile.render(holder.current, {
        sitekey: siteKey,
        action: TURNSTILE_ACTION,
      });
    }
  }, [ready, siteKey, state?.ok]);

  // A token works only once: get a new one after every answer.
  useEffect(() => {
    if (state && widget.current !== null) window.turnstile?.reset(widget.current);
  }, [state]);

  if (state?.ok) return <p role="status">{state.message}</p>;

  return (
    <form
      action={action}
      // React 19 clears the form after an action; keep what was typed when it failed.
      onReset={(event) => event.preventDefault()}
      className="space-y-4"
    >
      <Script
        src="https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit"
        onReady={markReady}
      />
      <label className="block">
        Tipo
        <select name="type" required defaultValue="" className={field}>
          <option value="" disabled>
            Escolha
          </option>
          <option value="group">Grupo</option>
          <option value="channel">Canal</option>
        </select>
      </label>
      <label className="block">
        Nome
        <input name="title" required minLength={3} maxLength={120} className={field} />
      </label>
      <label className="block">
        Link público
        <input
          name="link"
          required
          maxLength={300}
          placeholder="https://t.me/nome"
          className={field}
        />
      </label>
      <label className="block">
        Categoria
        <select name="category" required defaultValue="" className={field}>
          <option value="" disabled>
            Escolha
          </option>
          {categories.map((category) => (
            <option key={category.slug} value={category.slug}>
              {category.name}
            </option>
          ))}
        </select>
      </label>
      <label className="block">
        Descrição (opcional)
        <textarea name="description" rows={4} maxLength={2000} className={field} />
      </label>
      <label className="block">
        Seu e-mail (opcional, nunca é publicado)
        <input type="email" name="contact" maxLength={254} className={field} />
      </label>
      <div className="hidden" aria-hidden="true">
        <input name="website" tabIndex={-1} autoComplete="off" />
      </div>
      <div ref={holder} />
      {state && <p role="alert">{state.message}</p>}
      <button
        type="submit"
        disabled={pending}
        className="bg-brand-600 hover:bg-brand-700 rounded-xl px-5 py-2.5 font-semibold text-white disabled:opacity-60"
      >
        {pending ? "Enviando..." : "Enviar para revisão"}
      </button>
    </form>
  );
}
