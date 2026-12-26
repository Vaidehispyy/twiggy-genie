"use client";

import { useId, useState } from "react";
import type { ToolEvent } from "@/lib/api";
import { OrderIcon } from "./OrderIcon";

export function ToolEventCard({ event }: { event: ToolEvent }) {
  const [expanded, setExpanded] = useState(false);
  const detailsId = useId();

  return (
    <div className={`tool-event ${event.outcome === "error" ? "is-error" : "is-ok"}`}>
      <button
        type="button"
        className="tool-event-toggle"
        onClick={() => setExpanded((prev) => !prev)}
        aria-expanded={expanded}
        aria-controls={expanded ? detailsId : undefined}
      >
        <span className="tool-label">{event.label || event.toolName}</span>
        <span className="tool-outcome">{event.outcome === "ok" ? "Succeeded" : "Blocked / Error"}</span>
        <span className="tool-chevron">{expanded ? "Hide" : "Details"}<OrderIcon name="down" size={14} /></span>
      </button>

      {expanded ? (
        <div id={detailsId} className="tool-event-body">
          <div>
            <strong>Tool:</strong> <code>{event.toolName}</code>
          </div>
          <div>
            <strong>Purpose:</strong> {event.purpose}
          </div>
          <div>
            <strong>Outcome:</strong> {event.outcome === "ok" ? "Succeeded" : "Blocked / Error"}
          </div>
          <div>
            <strong>Result:</strong> {event.summary}
          </div>
        </div>
      ) : null}
    </div>
  );
}
