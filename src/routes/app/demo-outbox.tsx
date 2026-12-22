import { createFileRoute } from "@tanstack/react-router";
import { DemoOutboxPage } from "../../client/pages/demo-outbox";

export const Route = createFileRoute("/demo-outbox")({
  component: DemoOutboxPage,
});
