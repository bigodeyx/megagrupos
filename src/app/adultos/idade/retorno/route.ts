// Where the verification service sends the visitor back. Its query string is ignored.
import { redirect } from "next/navigation";
import { finishAgeCheck, requireAdultSection } from "@/lib/adult/gate";

export async function GET() {
  await requireAdultSection();
  let result = { passed: false, next: "/adultos" };
  try {
    result = await finishAgeCheck();
  } catch (error) {
    console.error(error instanceof Error ? error.message : "Age check could not finish.");
  }
  redirect(result.passed ? result.next : `${result.next}?verificacao=falhou`);
}
