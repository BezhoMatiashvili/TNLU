import Script from "next/script";

export const metadata = { title: "Chat" };

export default function ChatPage() {
  return (
    <main
      style={{
        minHeight: "100vh",
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        fontFamily: "system-ui, sans-serif",
        color: "#111827",
        background: "#f9fafb",
      }}
    >
      <div style={{ textAlign: "center", padding: 24 }}>
        <h1 style={{ fontSize: 20, fontWeight: 600 }}>Need help?</h1>
        <p style={{ fontSize: 14, color: "#6b7280", marginTop: 8 }}>
          Click the chat bubble in the bottom-right corner to start a conversation.
        </p>
      </div>
      <Script src="/chat-widget.js" strategy="afterInteractive" />
    </main>
  );
}
