/** The public demo in the browser (docs/demo.md): its status, starting, and ending it. */
import { apiSend } from "./api";
import { clearTabBusiness } from "./tab-business";

export type DemoStatus = {
  /** This browser had a demo, and it is over. */
  ended: boolean;
  /** False: the operator hasn't set up Turnstile. */
  available: boolean;
  busy: boolean;
  siteKey: string | null;
  hours: number;
};

/** Deletes the visitor's demo now, then loads the front page for a new one. */
export async function endDemo(): Promise<void> {
  await apiSend("/api/demo/end", "POST");
  clearTabBusiness();
  window.location.assign("/");
}

/** "3 h 12 min", "12 min", "less than a minute". */
export function timeLeft(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return "less than a minute";
  const hours = Math.floor(minutes / 60);
  return hours ? `${hours} h ${minutes % 60} min` : `${minutes} min`;
}
