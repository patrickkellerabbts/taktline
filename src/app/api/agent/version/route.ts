// Stand des Servers für `taktline version`. Ohne Anmeldung: Der SHA steht
// ohnehin auf /about und in jeder Antwort der Agenten-API (X-Taktline-Build).
export function GET() {
  return Response.json({ build: process.env.NEXT_PUBLIC_BUILD_SHA ?? 'unknown' });
}
