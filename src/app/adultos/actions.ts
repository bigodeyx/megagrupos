"use server";

import { redirect } from "next/navigation";
import { adultRecordExists } from "@/lib/adult/catalog";
import { grantAdultAccess, requireAdultSection, revokeAdultAccess } from "@/lib/adult/gate";
import { fileReport } from "@/lib/adult/reports";

const field = (form: FormData, name: string) => String(form.get(name) ?? "");

/** Only an address inside the section, so the form cannot send the visitor elsewhere. */
const inside = (path: string) => (/^\/adultos(\/[a-z0-9-]+)*$/.test(path) ? path : "/adultos");

export async function confirmAge(form: FormData) {
  await requireAdultSection();
  await grantAdultAccess();
  redirect(inside(field(form, "next")));
}

export async function leaveAdultSection() {
  await requireAdultSection();
  await revokeAdultAccess();
  redirect("/");
}

export async function sendReport(form: FormData) {
  await requireAdultSection();
  const result = fileReport(
    {
      slug: field(form, "slug"),
      reason: field(form, "reason"),
      details: field(form, "details"),
      contact: field(form, "contact"),
    },
    adultRecordExists,
  );
  const query = result.ok
    ? new URLSearchParams({
        protocolo: result.report.protocol,
        ...(result.report.suspends ? { suspensa: "1" } : {}),
      })
    : new URLSearchParams({ erro: result.error, ficha: field(form, "slug") });
  redirect(`/adultos/denunciar?${query}`);
}
