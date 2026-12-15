import Link from "next/link";
import { createDb } from "@frameos-cloud/db";
import { AdminNav } from "../../../src/components/AdminNav";
import { AppShell } from "../../../src/components/AppShell";
import { ResolveReportButton } from "../../../src/components/ResolveReportButton";
import { SortableTable } from "../../../src/components/SortableTable";
import {
  listOpenAiReplyReportsForAdmin,
  listOpenReportsForAdmin,
} from "../../../src/lib/admin";
import { requireSuperadmin } from "../../../src/lib/admin-page";
import { formatDateTime } from "../../../src/lib/format";

export const metadata = { title: "Reports" };

// A reply is as long as the AI made it: its first line, the rest on a click.
function Reply({ text }: { text: string }) {
  const line = text.replace(/\s+/g, " ").trim();
  if (line.length <= 160 && !text.trim().includes("\n")) {
    return <span className="copy">{line}</span>;
  }
  return (
    <details>
      <summary className="copy">{line.slice(0, 160)}…</summary>
      <p className="copy" style={{ overflowWrap: "anywhere", whiteSpace: "pre-wrap" }}>
        {text}
      </p>
    </details>
  );
}

export default async function AdminReportsPage() {
  await requireSuperadmin("/admin/reports");

  const db = createDb();
  const [reports, aiReports] = await Promise.all([
    listOpenReportsForAdmin(db),
    listOpenAiReplyReportsForAdmin(db),
  ]);

  return (
    // noCapture: reports carry the reporter's email, the reported scene's
    // name and what the AI wrote in a private chat.
    <AppShell isSuperadmin noCapture title="Reports">
      <div className="content-header">
        <div>
          <p className="copy">
            Open reports from signed-in users, oldest first. Resolving only
            closes a report — pull the scene or ban the publisher from the
            scenes list if action is needed.
          </p>
        </div>
      </div>

      <AdminNav />

      <section className="section-block">
        <h2>Scenes</h2>
        {reports.length === 0 ? (
          <section className="card">
            <p>No open reports. Nothing needs your attention.</p>
          </section>
        ) : (
          <SortableTable
            columns={[
              { key: "reported", label: "Reported" },
              { key: "scene", label: "Scene" },
              { key: "reason", label: "Reason" },
              { key: "reporter", label: "Reporter" },
              { key: "actions", label: "Actions", sortable: false },
            ]}
            rows={reports.map((report) => ({
              cells: [
                formatDateTime(report.createdAt),
                <>
                  {report.sceneSlug ? (
                    <Link href={`/s/${report.sceneSlug}`}>
                      {report.sceneName ?? report.sceneSlug}
                    </Link>
                  ) : (
                    (report.sceneName ?? "deleted scene")
                  )}
                  {report.sceneStatus === "pulled" ? (
                    <span className="risk-badge">pulled</span>
                  ) : null}
                </>,
                <span className="copy">{report.reason}</span>,
                <span className="copy">{report.reporterEmail ?? "—"}</span>,
                <div className="inline-actions">
                  <ResolveReportButton reportId={report.id} />
                  {report.sceneSlug ? (
                    <Link
                      className="button"
                      href={`/admin/scenes?q=${encodeURIComponent(report.sceneSlug)}`}
                    >
                      Moderate
                    </Link>
                  ) : null}
                </div>,
              ],
              key: report.id,
              sort: [
                report.createdAt.getTime(),
                report.sceneName ?? report.sceneSlug,
                report.reason,
                report.reporterEmail,
                null,
              ],
            }))}
          />
        )}
      </section>

      <section className="section-block">
        <h2>AI replies</h2>
        {aiReports.length === 0 ? (
          <section className="card">
            <p>No open reports. Nothing needs your attention.</p>
          </section>
        ) : (
          <SortableTable
            columns={[
              { key: "reported", label: "Reported" },
              { key: "reply", label: "What the AI wrote" },
              { key: "reason", label: "Reason" },
              { key: "reporter", label: "Reporter" },
              { key: "actions", label: "Actions", sortable: false },
            ]}
            rows={aiReports.map((report) => ({
              cells: [
                formatDateTime(report.createdAt),
                <Reply key="reply" text={report.reply} />,
                <span className="copy" key="reason">{report.reason}</span>,
                <span className="copy" key="reporter">{report.reporterEmail ?? "—"}</span>,
                <ResolveReportButton key="actions" queue="ai-reports" reportId={report.id} />,
              ],
              key: report.id,
              sort: [
                report.createdAt.getTime(),
                report.reply,
                report.reason,
                report.reporterEmail,
                null,
              ],
            }))}
          />
        )}
      </section>
    </AppShell>
  );
}
