"use client";

import { useEffect, useState } from "react";

interface HealthResponse {
  status: string;
  service: string;
  timestamp: string;
  database: {
    configured: boolean;
    connected: boolean;
    message: string;
  };
}

const API_URL = process.env.NEXT_PUBLIC_API_URL ?? "http://localhost:4000";

export default function HomePage() {
  const [health, setHealth] = useState<HealthResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let active = true;

    fetch(`${API_URL}/health`, { cache: "no-store" })
      .then(async (res) => {
        if (!res.ok) {
          throw new Error(`HTTP ${res.status}`);
        }
        return (await res.json()) as HealthResponse;
      })
      .then((data) => {
        if (active) {
          setHealth(data);
          setError(null);
        }
      })
      .catch((err: unknown) => {
        if (active) {
          setError(err instanceof Error ? err.message : "Failed to reach backend");
          setHealth(null);
        }
      })
      .finally(() => {
        if (active) {
          setLoading(false);
        }
      });

    return () => {
      active = false;
    };
  }, []);

  const dbStatus = !health
    ? { label: loading ? "Checking..." : "Unknown", tone: "warn" as const, detail: "Waiting for backend" }
    : health.database.connected
      ? { label: "Connected", tone: "ok" as const, detail: "PostgreSQL responded to SELECT 1" }
      : { label: health.database.configured ? "Unreachable" : "Not configured", tone: "warn" as const, detail: health.database.message };

  return (
    <main className="card">
      <h1>Twiggy Genie</h1>
      <p className="subtitle">Workspace health check — Next.js web + Express API + PostgreSQL</p>

      <div className="rows">
        <div className="row">
          <div>
            <div className="label">Frontend (apps/web)</div>
            <div className="detail">Next.js running on port 3001</div>
          </div>
          <span className="badge ok">Running</span>
        </div>

        <div className="row">
          <div>
            <div className="label">Backend (apps/server)</div>
            <div className="detail">{API_URL}/health</div>
          </div>
          {loading ? (
            <span className="badge warn">Checking...</span>
          ) : health ? (
            <span className="badge ok">Running</span>
          ) : (
            <span className="badge err">Offline</span>
          )}
        </div>

        <div className="row">
          <div>
            <div className="label">Database (PostgreSQL)</div>
            <div className="detail">{dbStatus.detail}</div>
          </div>
          <span className={`badge ${dbStatus.tone}`}>{dbStatus.label}</span>
        </div>
      </div>

      {health ? <pre>{JSON.stringify(health, null, 2)}</pre> : null}
      {error ? <pre>{`Backend error: ${error}`}</pre> : null}
    </main>
  );
}
