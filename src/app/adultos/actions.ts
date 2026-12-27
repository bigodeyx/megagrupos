"use server";

import { headers } from "next/headers";
import { redirect } from "next/navigation";
import { grantAdultAccess, requireAdultSection, revokeAdultAccess } from "@/lib/adult/gate";
import { reporterKey, reportStore } from "@/lib/adult/store";

const field = (form: FormData, name: string) => String(form.get(name) ?? "");

/** Only an address inside the section, so the form cannot send the visitor elsewhere. */
const inside = (path: string) => (/^\/adultos(\/[a-z0-9-]+)*$/.test(path) ? path : "/adultos");

export async function confirmAge(form: FormData) {
  await requireAdultSection();
  await grantAdultAccess({ declared: field(form, "declared") });
  redirect(inside(field(form, "next")));
}

export async function leaveAdultSection() {
  await requireAdultSection();
  await revokeAdultAccess();
  redirect("/");
}

export async function sendReport(form: FormData) {
  await requireAdultSection();
  const sent = await headers();
  const result = await reportStore().file({
    slug: field(form, "slug"),
    reason: field(form, "reason"),
    details: field(form, "details"),
    contact: field(form, "contact"),
    reporter: reporterKey((name) => sent.get(name)),
  });
  const query = result.ok
    ? new URLSearchParams({
        protocolo: result.report.protocol,
        ...(result.report.suspends ? { suspensa: "1" } : {}),
      })
    : new URLSearchParams({ erro: result.error, ficha: field(form, "slug") });
  redirect(`/adultos/denunciar?${query}`);
}
