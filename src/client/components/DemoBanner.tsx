/** The public demo's banner (docs/demo.md): that this is a demo, the time left, and "Start over". */
import { Link } from "@tanstack/react-router";
import { useQueryClient } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { errorMessage } from "../lib/api";
import { endDemo, timeLeft } from "../lib/demo";
import { SESSION_QUERY_KEY } from "../lib/session";

export function DemoBanner({ expiresAt }: { expiresAt: number | null }) {
  const queryClient = useQueryClient();
  const [now, setNow] = useState(() => Date.now());
  const [ending, setEnding] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const over = expiresAt !== null && expiresAt <= now;

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 15_000);
    return () => clearInterval(timer);
  }, []);
  // Time's up: the session check finds the demo gone and shows the front page.
  useEffect(() => {
    if (over) void queryClient.invalidateQueries({ queryKey: SESSION_QUERY_KEY });
  }, [over, queryClient]);

  const startOver = async () => {
    setEnding(true);
    setError(null);
    try {
      await endDemo();
    } catch (err) {
      setError(errorMessage(err));
      setEnding(false);
    }
  };

  return (
    <section className="update-banner" aria-label="Demo">
      <span>
        <strong>This is a demo.</strong> The data is made up, and nothing is emailed or charged.
        {expiresAt !== null && !over ? ` It deletes itself in ${timeLeft(expiresAt - now)}.` : ""}
      </span>
      <Link to="/demo-outbox">Demo outbox</Link>
      <button type="button" className="btn sm" onClick={startOver} disabled={ending}>
        {ending ? "Starting over…" : "Start over"}
      </button>
      {error ? <span role="alert">{error}</span> : null}
    </section>
  );
}
