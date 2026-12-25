import { ImageResponse } from "next/og";

export const dynamic = "force-static";

/** The sharing image, generated at build time. */
export function GET() {
  return new ImageResponse(
    <div
      style={{
        width: "100%",
        height: "100%",
        display: "flex",
        flexDirection: "column",
        justifyContent: "center",
        padding: 96,
        background: "#065f46",
        color: "#ffffff",
      }}
    >
      <div style={{ fontSize: 110 }}>MegaGrupos</div>
      <div style={{ fontSize: 44, marginTop: 24 }}>Grupos e canais do Telegram</div>
    </div>,
    { width: 1200, height: 630 },
  );
}
