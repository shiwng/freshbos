/** The public demo's outbox (docs/demo.md): the emails it would have sent. */
import { useQuery } from "@tanstack/react-query";
import { apiGet, errorMessage } from "../lib/api";
import { usePageTitle } from "../lib/page-title";

type OutboxEmail = {
  id: number;
  sentAt: string;
  from: string;
  to: string;
  cc: string;
  subject: string;
  body: string;
  attachments: string[];
};

export function DemoOutboxPage() {
  usePageTitle("Demo outbox");
  const outbox = useQuery({
    queryKey: ["demo-outbox"],
    queryFn: () => apiGet<{ data: OutboxEmail[] }>("/api/demo/outbox"),
    refetchInterval: 10_000,
    meta: { silentError: true },
  });
  const emails = outbox.data?.data ?? [];
  return (
    <div>
      <h1>Demo outbox</h1>
      <p className="muted">
        The demo doesn't send email. What it would have sent is here instead, newest first.
      </p>
      {outbox.error ? <p role="alert">{errorMessage(outbox.error)}</p> : null}
      {outbox.isSuccess && !emails.length ? (
        <div className="card pad">
          <p>Nothing yet. Open an invoice and send it to its client.</p>
        </div>
      ) : null}
      {emails.map((email) => (
        <details key={email.id} className="card pad" style={{ marginBottom: 12 }}>
          <summary>
            <strong>{email.subject}</strong>{" "}
            <span className="muted">
              to {email.to}, {new Date(email.sentAt).toLocaleString()}
            </span>
          </summary>
          <p className="muted">
            From {email.from}
            {email.cc ? `, copied to ${email.cc}` : ""}
          </p>
          <pre style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere", fontFamily: "inherit" }}>
            {linked(email.body)}
          </pre>
          {email.attachments.length ? (
            <p className="muted">Attached: {email.attachments.join(", ")}</p>
          ) : null}
        </details>
      ))}
    </div>
  );
}

/** The text with its web addresses as links (a client opens the invoice from one). */
function linked(text: string) {
  return text.split(/(https?:\/\/[^\s<>"]+)/).map((part, i) =>
    i % 2 ? (
      <a key={i} href={part} target="_blank" rel="noopener noreferrer">
        {part}
      </a>
    ) : (
      part
    ),
  );
}
