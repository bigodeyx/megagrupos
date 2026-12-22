/** Liveness only: empty body, nothing about the version, the database or the verifier. */
export function GET() {
  return new Response(null, { status: 200 });
}
